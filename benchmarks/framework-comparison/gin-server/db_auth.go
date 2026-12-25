package main

import (
	"crypto/ecdsa"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"crypto/x509"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"math/big"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/lib/pq"
	"golang.org/x/crypto/pbkdf2"
)

const (
	authIssuer   = "https://auth.supacloud.internal"
	authAudience = "supacloud-api"
	authClientID = "supacloud-web"
	dbPoolMax    = 32
)

type loginRequest struct {
	Email    string `json:"email" binding:"required,min=5,max=128"`
	Password string `json:"password" binding:"required,min=8,max=128"`
}

type profileUpdateRequest struct {
	DisplayName string `json:"displayName" binding:"required,min=2,max=64"`
}

type jwtClaims struct {
	Iss      string      `json:"iss"`
	Aud      interface{} `json:"aud"`
	Sub      string      `json:"sub"`
	Sid      string      `json:"sid"`
	ClientID string      `json:"client_id"`
	Role     string      `json:"role"`
	Exp      int64       `json:"exp"`
	Iat      int64       `json:"iat"`
}

type sessionUserRow struct {
	ID          string
	Email       string
	DisplayName string
	TenantID    string
	Role        string
	Permissions []string
}

func parseECPublicKey(pemStr string) (*ecdsa.PublicKey, error) {
	block, _ := pem.Decode([]byte(pemStr))
	if block == nil {
		return nil, errors.New("failed to decode public key PEM")
	}
	pub, err := x509.ParsePKIXPublicKey(block.Bytes)
	if err != nil {
		return nil, err
	}
	ecPub, ok := pub.(*ecdsa.PublicKey)
	if !ok {
		return nil, errors.New("not an ECDSA public key")
	}
	return ecPub, nil
}

func parseECPrivateKey(pemStr string) (*ecdsa.PrivateKey, error) {
	block, _ := pem.Decode([]byte(pemStr))
	if block == nil {
		return nil, errors.New("failed to decode private key PEM")
	}
	priv, err := x509.ParsePKCS8PrivateKey(block.Bytes)
	if err != nil {
		return nil, err
	}
	ecPriv, ok := priv.(*ecdsa.PrivateKey)
	if !ok {
		return nil, errors.New("not an ECDSA private key")
	}
	return ecPriv, nil
}

func audienceMatches(aud interface{}) bool {
	switch v := aud.(type) {
	case string:
		return v == authAudience
	case []interface{}:
		for _, item := range v {
			if s, ok := item.(string); ok && s == authAudience {
				return true
			}
		}
	}
	return false
}

func verifyES256Bearer(authHeader string, pubKey *ecdsa.PublicKey) (string, string, error) {
	if len(authHeader) <= 7 || !strings.EqualFold(authHeader[:7], "Bearer ") {
		return "", "", errors.New("missing bearer token")
	}
	token := strings.TrimSpace(authHeader[7:])
	if token == "" || len(token) > 16384 || strings.ContainsAny(token, " \t\r\n") {
		return "", "", errors.New("invalid token")
	}
	firstDot := strings.IndexByte(token, '.')
	lastDot := strings.LastIndexByte(token, '.')
	if firstDot <= 0 || lastDot <= firstDot+1 || lastDot >= len(token)-1 {
		return "", "", errors.New("malformed jwt")
	}
	headerB64 := token[:firstDot]
	payloadB64 := token[firstDot+1 : lastDot]
	sigB64 := token[lastDot+1:]
	if strings.IndexByte(payloadB64, '.') >= 0 {
		return "", "", errors.New("malformed jwt segments")
	}

	headerJSON, err := base64.RawURLEncoding.DecodeString(headerB64)
	if err != nil {
		return "", "", err
	}
	var hdr struct {
		Alg string `json:"alg"`
	}
	if err := json.Unmarshal(headerJSON, &hdr); err != nil || hdr.Alg != "ES256" {
		return "", "", errors.New("unexpected alg")
	}

	sigBytes, err := base64.RawURLEncoding.DecodeString(sigB64)
	if err != nil || len(sigBytes) != 64 {
		return "", "", errors.New("invalid es256 signature length")
	}
	digest := sha256.Sum256([]byte(token[:lastDot]))
	r := new(big.Int).SetBytes(sigBytes[:32])
	s := new(big.Int).SetBytes(sigBytes[32:])
	if !ecdsa.Verify(pubKey, digest[:], r, s) {
		return "", "", errors.New("invalid signature")
	}

	payloadJSON, err := base64.RawURLEncoding.DecodeString(payloadB64)
	if err != nil {
		return "", "", err
	}
	var claims jwtClaims
	if err := json.Unmarshal(payloadJSON, &claims); err != nil {
		return "", "", err
	}
	nowSec := time.Now().Unix()
	if claims.Iss != authIssuer || !audienceMatches(claims.Aud) || claims.ClientID != authClientID || claims.Role != "authenticated" {
		return "", "", errors.New("invalid claims")
	}
	if claims.Sub == "" || claims.Sid == "" || claims.Exp <= nowSec || claims.Iat == 0 {
		return "", "", errors.New("expired or missing required claims")
	}
	return claims.Sub, claims.Sid, nil
}

func signES256Token(privKey *ecdsa.PrivateKey, userID, sessionID string) (string, error) {
	hdr := `{"alg":"ES256","kid":"bench-es256-k1","typ":"JWT"}`
	nowSec := time.Now().Unix()
	payloadBytes, err := json.Marshal(map[string]interface{}{
		"iss":       authIssuer,
		"aud":       authAudience,
		"sub":       userID,
		"sid":       sessionID,
		"client_id": authClientID,
		"role":      "authenticated",
		"iat":       nowSec - 5,
		"exp":       nowSec + 3600,
	})
	if err != nil {
		return "", err
	}
	signingInput := base64.RawURLEncoding.EncodeToString([]byte(hdr)) + "." + base64.RawURLEncoding.EncodeToString(payloadBytes)
	digest := sha256.Sum256([]byte(signingInput))
	r, s, err := ecdsa.Sign(rand.Reader, privKey, digest[:])
	if err != nil {
		return "", err
	}
	sig := make([]byte, 64)
	rBytes := r.Bytes()
	sBytes := s.Bytes()
	copy(sig[32-len(rBytes):32], rBytes)
	copy(sig[64-len(sBytes):64], sBytes)
	return signingInput + "." + base64.RawURLEncoding.EncodeToString(sig), nil
}

func randomSessionID() string {
	buf := make([]byte, 16)
	_, _ = rand.Read(buf)
	return "sess_login_" + hex.EncodeToString(buf)
}

func registerDbAuthRoutes(router *gin.Engine) (func(), error) {
	dbURL := os.Getenv("DATABASE_URL")
	pubPem := os.Getenv("BENCH_JWT_PUBLIC_PEM")
	privPem := os.Getenv("BENCH_JWT_PRIVATE_PEM")
	if dbURL == "" || pubPem == "" || privPem == "" {
		return nil, errors.New("missing DATABASE_URL, BENCH_JWT_PUBLIC_PEM, or BENCH_JWT_PRIVATE_PEM")
	}

	pubKey, err := parseECPublicKey(pubPem)
	if err != nil {
		return nil, err
	}
	privKey, err := parseECPrivateKey(privPem)
	if err != nil {
		return nil, err
	}

	if !strings.Contains(dbURL, "sslmode=") {
		sep := "?"
		if strings.Contains(dbURL, "?") {
			sep = "&"
		}
		dbURL = dbURL + sep + "sslmode=disable"
	}

	db, err := sql.Open("postgres", dbURL)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(dbPoolMax)
	db.SetMaxIdleConns(dbPoolMax)
	db.SetConnMaxLifetime(30 * time.Minute)
	if err := db.Ping(); err != nil {
		_ = db.Close()
		return nil, err
	}

	stmtSessionJoin, err := db.Prepare(`
		SELECT u.id, u.email, u.display_name, u.tenant_id, u.role, u.permissions
		FROM auth_sessions s
		INNER JOIN auth_users u ON u.id = s.user_id
		WHERE s.id = $1 AND s.user_id = $2 AND s.revoked_at IS NULL AND s.expires_at > NOW() AND u.is_active = TRUE
		LIMIT 1`)
	if err != nil {
		_ = db.Close()
		return nil, err
	}

	stmtLoginLookup, err := db.Prepare(`
		SELECT id, email, password_salt, password_hash, tenant_id, role, is_active
		FROM auth_users WHERE email = $1 LIMIT 1`)
	if err != nil {
		_ = stmtSessionJoin.Close()
		_ = db.Close()
		return nil, err
	}

	stmtLoginInsert, err := db.Prepare(`
		INSERT INTO auth_sessions (id, user_id, tenant_id, client_id, expires_at)
		VALUES ($1, $2, $3, $4, NOW() + INTERVAL '1 hour')`)
	if err != nil {
		_ = stmtLoginLookup.Close()
		_ = stmtSessionJoin.Close()
		_ = db.Close()
		return nil, err
	}

	stmtProfileUpdate, err := db.Prepare(`
		UPDATE auth_users
		SET display_name = $1, updated_at = NOW()
		WHERE id = $2 AND is_active = TRUE
		RETURNING id, email, display_name, tenant_id, role`)
	if err != nil {
		_ = stmtLoginInsert.Close()
		_ = stmtLoginLookup.Close()
		_ = stmtSessionJoin.Close()
		_ = db.Close()
		return nil, err
	}

	authenticate := func(c *gin.Context, requiredPerm string) (*sessionUserRow, bool) {
		userID, sessionID, err := verifyES256Bearer(c.GetHeader("Authorization"), pubKey)
		if err != nil {
			c.JSON(http.StatusUnauthorized, gin.H{"error": "Authentication required", "code": "AUTHENTICATION_REQUIRED"})
			return nil, false
		}
		var row sessionUserRow
		err = stmtSessionJoin.QueryRowContext(c.Request.Context(), sessionID, userID).Scan(
			&row.ID, &row.Email, &row.DisplayName, &row.TenantID, &row.Role, pq.Array(&row.Permissions),
		)
		if err != nil {
			c.JSON(http.StatusForbidden, gin.H{"error": "Session revoked or inactive", "code": "APPLICATION_ACCESS_DENIED"})
			return nil, false
		}
		if requiredPerm != "" {
			allowed := false
			for _, p := range row.Permissions {
				if p == requiredPerm {
					allowed = true
					break
				}
			}
			if !allowed {
				c.JSON(http.StatusForbidden, gin.H{"error": "Insufficient permissions", "code": "FORBIDDEN"})
				return nil, false
			}
		}
		return &row, true
	}

	router.POST("/auth/login", func(c *gin.Context) {
		var body loginRequest
		if err := c.ShouldBindJSON(&body); err != nil {
			c.JSON(http.StatusUnprocessableEntity, gin.H{"error": "Validation failed"})
			return
		}
		var id, email, salt, hashHex, tenantID, role string
		var isActive bool
		err := stmtLoginLookup.QueryRowContext(c.Request.Context(), body.Email).Scan(
			&id, &email, &salt, &hashHex, &tenantID, &role, &isActive,
		)
		if err != nil {
			c.JSON(http.StatusUnauthorized, gin.H{"error": "Invalid credentials"})
			return
		}
		expectedBytes, err := hex.DecodeString(hashHex)
		if err != nil {
			c.JSON(http.StatusUnauthorized, gin.H{"error": "Invalid credentials"})
			return
		}
		actualBytes := pbkdf2.Key([]byte(body.Password), []byte(salt), 1000, 32, sha256.New)
		if subtle.ConstantTimeCompare(actualBytes, expectedBytes) != 1 {
			c.JSON(http.StatusUnauthorized, gin.H{"error": "Invalid credentials"})
			return
		}
		if !isActive {
			c.JSON(http.StatusForbidden, gin.H{"error": "Account disabled"})
			return
		}
		sessionID := randomSessionID()
		if _, err := stmtLoginInsert.ExecContext(c.Request.Context(), sessionID, id, tenantID, authClientID); err != nil {
			c.JSON(http.StatusInternalServerError, gin.H{"error": "Session write failed"})
			return
		}
		token, err := signES256Token(privKey, id, sessionID)
		if err != nil {
			c.JSON(http.StatusInternalServerError, gin.H{"error": "Token signing failed"})
			return
		}
		c.JSON(http.StatusOK, gin.H{
			"ok":          true,
			"userId":      id,
			"tenantId":    tenantID,
			"role":        role,
			"tokenType":   "Bearer",
			"accessToken": token,
		})
	})

	router.GET("/auth/me", func(c *gin.Context) {
		row, ok := authenticate(c, "")
		if !ok {
			return
		}
		c.JSON(http.StatusOK, gin.H{
			"ok":          true,
			"id":          row.ID,
			"email":       row.Email,
			"displayName": row.DisplayName,
			"tenantId":    row.TenantID,
			"role":        row.Role,
		})
	})

	router.POST("/auth/profile", func(c *gin.Context) {
		row, ok := authenticate(c, "profile:write")
		if !ok {
			return
		}
		var body profileUpdateRequest
		if err := c.ShouldBindJSON(&body); err != nil {
			c.JSON(http.StatusUnprocessableEntity, gin.H{"error": "Validation failed"})
			return
		}
		var id, email, displayName, tenantID, role string
		err := stmtProfileUpdate.QueryRowContext(c.Request.Context(), body.DisplayName, row.ID).Scan(
			&id, &email, &displayName, &tenantID, &role,
		)
		if err != nil {
			c.JSON(http.StatusForbidden, gin.H{"error": "User inactive"})
			return
		}
		c.JSON(http.StatusOK, gin.H{
			"ok":          true,
			"id":          id,
			"email":       email,
			"displayName": displayName,
			"tenantId":    tenantID,
			"role":        role,
		})
	})

	cleanup := func() {
		_ = stmtProfileUpdate.Close()
		_ = stmtLoginInsert.Close()
		_ = stmtLoginLookup.Close()
		_ = stmtSessionJoin.Close()
		_ = db.Close()
	}
	return cleanup, nil
}
