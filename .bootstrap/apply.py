import base64, hashlib, json, lzma, os, subprocess, tempfile

EXPECTED_SHA256 = "9435cbd61cfe9f0ed525ecbe78a08f7448931e2ddb41f6dbb3499289a586af0c"
p1 = open(".bootstrap/waves1-4.part1.b64").read()
p2 = open(".bootstrap/waves1-4.part2.b64").read()
b64 = "".join((p1 + p2).split())
actual = hashlib.sha256(b64.encode("ascii")).hexdigest()
assert actual == EXPECTED_SHA256, f"SHA256 mismatch: {actual}"
steps = json.loads(lzma.decompress(base64.b64decode(b64)).decode("utf-8"))

subprocess.check_call(["git", "config", "user.name", "huadong zuo"])
subprocess.check_call(["git", "config", "user.email", "11203929+zuohuadong@users.noreply.github.com"])

for idx, st in enumerate(steps, 1):
    if idx == 1 and os.path.exists(".bootstrap"):
        subprocess.check_call(["git", "rm", "-rf", ".bootstrap"])
    for old_p, new_p in st["renames"]:
        os.makedirs(os.path.dirname(new_p), exist_ok=True)
        subprocess.check_call(["git", "mv", old_p, new_p])
    for del_p in st["deletes"]:
        subprocess.check_call(["git", "rm", "-f", del_p])
    if st["patch"]:
        with tempfile.NamedTemporaryFile("w", delete=False, suffix=".patch") as pf:
            pf.write(st["patch"])
            pname = pf.name
        subprocess.check_call(["git", "apply", "--whitespace=nowarn", pname])
        os.unlink(pname)
    for wp, content in st["writes"].items():
        d = os.path.dirname(wp)
        if d:
            os.makedirs(d, exist_ok=True)
        with open(wp, "w", encoding="utf-8") as wf:
            wf.write(content)
    subprocess.check_call(["git", "add", "-A"])
    wf_diff = subprocess.check_output(["git", "diff", "--cached", "--name-only", "--", ".github/workflows"], text=True).strip()
    assert wf_diff == "", f"Unexpected workflow diff: {wf_diff}"
    subprocess.check_call(["git", "commit", "-m", st["msg"]])

subprocess.check_call(["git", "push", "origin", "HEAD:refs/heads/refactor/rust-bun-boundary-convergence"])
