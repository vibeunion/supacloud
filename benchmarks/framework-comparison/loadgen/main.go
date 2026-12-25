// Command loadgen is a small keep-alive HTTP load generator used by the
// framework comparison benchmark. It exists because a single Node fetch
// client saturates before the servers do on a multi-core host.
package main

import (
	"bytes"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net/http"
	"reflect"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
)

type output struct {
	Requests         int64   `json:"requests"`
	Errors           int64   `json:"errors"`
	RPS              float64 `json:"rps"`
	P50Ms            float64 `json:"p50Ms"`
	P95Ms            float64 `json:"p95Ms"`
	P99Ms            float64 `json:"p99Ms"`
	MaxMs            float64 `json:"maxMs"`
	ClientCpuPercent float64 `json:"clientCpuPercent"`
	DurationMs       float64 `json:"durationMs"`
}

type headerKV struct {
	key   string
	value string
}

type headerFlags []headerKV

func (h *headerFlags) String() string {
	parts := make([]string, 0, len(*h))
	for _, item := range *h {
		parts = append(parts, item.key+": "+item.value)
	}
	return strings.Join(parts, ", ")
}

func (h *headerFlags) Set(raw string) error {
	idx := strings.IndexByte(raw, ':')
	if idx <= 0 {
		return fmt.Errorf("invalid -header %q: expected 'Key: Value'", raw)
	}
	key := strings.TrimSpace(raw[:idx])
	val := strings.TrimSpace(raw[idx+1:])
	if key == "" {
		return fmt.Errorf("invalid -header %q: empty header name", raw)
	}
	*h = append(*h, headerKV{key: key, value: val})
	return nil
}

func main() {
	url := flag.String("url", "http://127.0.0.1:8080/json", "target url")
	method := flag.String("method", "GET", "http method")
	body := flag.String("body", "", "request body")
	expectJSON := flag.String("expect-json", "", "exact expected JSON payload object")
	expectSubset := flag.Bool("expect-subset", false, "require -expect-json keys as a subset rather than exact object match")
	concurrency := flag.Int("c", 64, "concurrent workers")
	requests := flag.Int64("n", 10_000, "stop after this many total requests")
	duration := flag.Duration("d", 0, "stop after this duration (0 disables)")
	warmup := flag.Duration("warmup", time.Second, "warmup duration when warmup-requests is 0")
	warmupRequests := flag.Int64("warmup-requests", 0, "warmup request count (overrides -warmup when > 0)")
	timeout := flag.Duration("timeout", 10*time.Second, "per-request timeout")
	jsonOutput := flag.Bool("json", false, "emit one JSON object instead of a line")
	requestID := flag.Bool("request-id", true, "send an x-request-id header")
	var extraHeaders headerFlags
	flag.Var(&extraHeaders, "header", "extra HTTP header 'Key: Value' (repeatable)")
	flag.Parse()

	var expectedMap map[string]interface{}
	if *expectJSON != "" {
		if err := json.Unmarshal([]byte(*expectJSON), &expectedMap); err != nil {
			panic(fmt.Sprintf("invalid -expect-json: %v", err))
		}
	}

	transport := &http.Transport{
		MaxIdleConns:        512,
		MaxIdleConnsPerHost: 512,
		MaxConnsPerHost:     512,
		IdleConnTimeout:     90 * time.Second,
		DisableCompression:  true,
	}
	client := &http.Client{Transport: transport, Timeout: *timeout}

	if *warmupRequests > 0 {
		warmOut := run(client, *url, *method, *body, extraHeaders, expectedMap, *expectSubset, *concurrency, *warmupRequests, 0, *requestID, false)
		if warmOut.Errors > 0 {
			if *jsonOutput {
				encoded, _ := json.Marshal(warmOut)
				fmt.Println(string(encoded))
			}
			panic(fmt.Sprintf("warmup failed with %d errors", warmOut.Errors))
		}
	} else if *warmup > 0 {
		run(client, *url, *method, *body, extraHeaders, expectedMap, *expectSubset, *concurrency, 0, *warmup, *requestID, false)
	}
	result := run(client, *url, *method, *body, extraHeaders, expectedMap, *expectSubset, *concurrency, *requests, *duration, *requestID, true)

	if *jsonOutput {
		encoded, err := json.Marshal(result)
		if err != nil {
			panic(err)
		}
		fmt.Println(string(encoded))
		return
	}
	fmt.Printf("requests=%d errors=%d rps=%.0f p50=%.2fms p95=%.2fms p99=%.2fms max=%.2fms clientCpu=%.1f%%\n",
		result.Requests, result.Errors, result.RPS, result.P50Ms, result.P95Ms, result.P99Ms, result.MaxMs, result.ClientCpuPercent)
}

func matchesExpected(responseBody []byte, expectedMap map[string]interface{}, subset bool) bool {
	if expectedMap == nil {
		return bytes.Contains(responseBody, []byte(`"ok":true`))
	}
	var actual map[string]interface{}
	if err := json.Unmarshal(responseBody, &actual); err != nil {
		return false
	}
	if !subset {
		return reflect.DeepEqual(actual, expectedMap)
	}
	for key, expectedVal := range expectedMap {
		actualVal, ok := actual[key]
		if !ok || !reflect.DeepEqual(actualVal, expectedVal) {
			return false
		}
	}
	return true
}

func run(
	client *http.Client,
	url, method, body string,
	extraHeaders []headerKV,
	expectedMap map[string]interface{},
	expectSubset bool,
	concurrency int,
	requests int64,
	duration time.Duration,
	requestID bool,
	measure bool,
) output {
	stop := make(chan struct{})
	if duration > 0 {
		time.AfterFunc(duration, func() { close(stop) })
	}
	var stopOnce sync.Once
	stopNow := func() { stopOnce.Do(func() { close(stop) }) }

	var before, after syscall.Rusage
	if measure {
		_ = syscall.Getrusage(syscall.RUSAGE_SELF, &before)
	}

	workerCount := concurrency
	if requests > 0 && int64(workerCount) > requests {
		workerCount = int(requests)
	}
	if workerCount < 1 {
		workerCount = 1
	}

	var wg sync.WaitGroup
	var issued atomic.Int64
	var successful atomic.Int64
	var errors atomic.Int64
	latencies := make([][]float64, workerCount)
	started := time.Now()

	for worker := 0; worker < workerCount; worker++ {
		wg.Add(1)
		go func(worker int) {
			defer wg.Done()
			local := make([]float64, 0, 4096)
			payload := []byte(body)
			for {
				select {
				case <-stop:
					latencies[worker] = local
					return
				default:
				}
				var seq int64
				if requests > 0 {
					seq = issued.Add(1)
					if seq > requests {
						stopNow()
						latencies[worker] = local
						return
					}
				}
				var reader io.Reader
				if body != "" {
					reader = bytes.NewReader(payload)
				}
				request, err := http.NewRequest(method, url, reader)
				if err != nil {
					errors.Add(1)
					continue
				}
				if body != "" {
					request.Header.Set("content-type", "application/json")
				}
				for _, h := range extraHeaders {
					request.Header.Set(h.key, h.value)
				}
				if requestID {
					request.Header.Set("x-request-id", fmt.Sprintf("bench-%d", seq))
				}
				start := time.Now()
				response, err := client.Do(request)
				if err != nil {
					errors.Add(1)
					continue
				}
				responseBody, err := io.ReadAll(response.Body)
				response.Body.Close()
				elapsed := time.Since(start).Seconds() * 1000
				if err != nil || response.StatusCode != 200 || !matchesExpected(responseBody, expectedMap, expectSubset) {
					errors.Add(1)
					continue
				}
				successful.Add(1)
				if measure {
					local = append(local, elapsed)
				}
			}
		}(worker)
	}

	wg.Wait()
	elapsed := time.Since(started)
	totalDone := successful.Load() + errors.Load()
	result := output{
		Requests:   totalDone,
		Errors:     errors.Load(),
		RPS:        float64(successful.Load()) / elapsed.Seconds(),
		DurationMs: float64(elapsed.Microseconds()) / 1000,
	}
	if measure {
		_ = syscall.Getrusage(syscall.RUSAGE_SELF, &after)
		cpu := time.Duration(after.Utime.Nano()-before.Utime.Nano()) + time.Duration(after.Stime.Nano()-before.Stime.Nano())
		result.ClientCpuPercent = float64(cpu) / float64(elapsed) * 100
	}
	if !measure {
		return result
	}
	flat := make([]float64, 0, int(successful.Load()))
	for _, local := range latencies {
		flat = append(flat, local...)
	}
	sort.Float64s(flat)
	if len(flat) == 0 {
		return result
	}
	result.P50Ms = percentile(flat, 0.50)
	result.P95Ms = percentile(flat, 0.95)
	result.P99Ms = percentile(flat, 0.99)
	result.MaxMs = flat[len(flat)-1]
	return result
}

func percentile(sorted []float64, fraction float64) float64 {
	index := int(float64(len(sorted)-1) * fraction)
	return sorted[index]
}
