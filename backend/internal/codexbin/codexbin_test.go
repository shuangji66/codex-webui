package codexbin

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"crypto/sha512"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// buildVendorTarball 造一个带完整 vendor 结构的假 tarball（codex 用可执行脚本模拟 --version）。
func buildVendorTarball(t *testing.T, version, triple string) ([]byte, string) {
	t.Helper()
	files := map[string]string{
		"package/vendor/" + triple + "/bin/codex":                "#!/bin/sh\necho codex-cli " + version + "\n",
		"package/vendor/" + triple + "/bin/codex-code-mode-host": "#!/bin/sh\necho host\n",
		"package/vendor/" + triple + "/codex-path/rg":            "#!/bin/sh\necho rg\n",
		"package/vendor/" + triple + "/codex-package.json":       `{"layoutVersion":1,"version":"` + version + `"}`,
	}
	var buf bytes.Buffer
	gz := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gz)
	for name, body := range files {
		mode := int64(0o644)
		if strings.Contains(name, "/bin/") || strings.HasSuffix(name, "/rg") {
			mode = 0o755
		}
		if err := tw.WriteHeader(&tar.Header{Name: name, Mode: mode, Size: int64(len(body))}); err != nil {
			t.Fatal(err)
		}
		if _, err := tw.Write([]byte(body)); err != nil {
			t.Fatal(err)
		}
	}
	_ = tw.Close()
	_ = gz.Close()
	sum := sha512.Sum512(buf.Bytes())
	return buf.Bytes(), "sha512-" + base64.StdEncoding.EncodeToString(sum[:])
}

func newFakeRegistry(t *testing.T, triple string) (*httptest.Server, string) {
	t.Helper()
	tgz, integrity := buildVendorTarball(t, "0.180.0", triple)
	tgzNext, integNext := buildVendorTarball(t, "0.181.0", triple)

	var mu sync.Mutex
	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		switch {
		case r.URL.Path == "/@openai/codex/-/codex-0.180.0-linux-x64.tgz":
			w.Write(tgz)
		case r.URL.Path == "/@openai/codex/-/codex-0.181.0-linux-x64.tgz":
			w.Write(tgzNext)
		case r.URL.Path == "/@openai/codex/0.180.0-linux-x64":
			json.NewEncoder(w).Encode(map[string]any{
				"version": "0.180.0-linux-x64",
				"dist":    map[string]any{"tarball": srv.URL + "/@openai/codex/-/codex-0.180.0-linux-x64.tgz", "integrity": integrity},
			})
		case r.URL.Path == "/@openai/codex/0.181.0-linux-x64":
			json.NewEncoder(w).Encode(map[string]any{
				"version": "0.181.0-linux-x64",
				"dist":    map[string]any{"tarball": srv.URL + "/@openai/codex/-/codex-0.181.0-linux-x64.tgz", "integrity": integNext},
			})
		case r.URL.Path == "/@openai/codex":
			json.NewEncoder(w).Encode(map[string]any{
				"dist-tags": map[string]any{"latest": "0.180.0"},
				"versions":  map[string]any{"0.180.0-linux-x64": struct{}{}, "0.181.0-linux-x64": struct{}{}, "0.181.0-alpha.1-linux-x64": struct{}{}},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	return srv, triple
}

func newTestManager(t *testing.T, srv *httptest.Server, triple string) *Manager {
	t.Helper()
	m, err := Open(filepath.Join(t.TempDir(), "versions"))
	if err != nil {
		t.Fatal(err)
	}
	m.platform = "linux-x64"
	m.triple = triple
	m.registries[SourceOfficial] = srv.URL
	_ = m.SetSource(SourceOfficial)
	return m
}

func TestCheckListsStablePlatformVersions(t *testing.T) {
	triple := "x86_64-unknown-linux-musl"
	srv, triple := newFakeRegistry(t, triple)
	m := newTestManager(t, srv, triple)

	res, err := m.Check(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	if res.Latest != "0.180.0" {
		t.Fatalf("latest 不对: %s", res.Latest)
	}
	// alpha 预发布版本不应混进正式版列表。
	for _, v := range res.Versions {
		if strings.Contains(v, "alpha") {
			t.Fatalf("列表混入了预发布版本: %v", res.Versions)
		}
	}
}

func TestInstallExtractsFullVendorAndAutoActivatesFirst(t *testing.T) {
	triple := "x86_64-unknown-linux-musl"
	srv, triple := newFakeRegistry(t, triple)
	m := newTestManager(t, srv, triple)

	if err := m.StartInstall("0.180.0", SourceOfficial); err != nil {
		t.Fatal(err)
	}
	var st Status
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		st = m.Status()
		if st.Job != nil && isFinal(st.Job.Phase) {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if st.Job == nil || st.Job.Phase != PhaseDone {
		t.Fatalf("安装未完成: %+v", st.Job)
	}
	if st.Active != "0.180.0" {
		t.Fatalf("首个安装应自动设为生效版本: active=%s", st.Active)
	}

	// vendor 布局必须完整保留（codex-code-mode-host 与 rg 都在）。
	bin, err := m.BinPath()
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(bin, "vendor/"+triple+"/bin/codex") {
		t.Fatalf("BinPath 布局不对: %s", bin)
	}
	base := filepath.Dir(filepath.Dir(bin))
	for _, rel := range []string{"codex-code-mode-host", "../codex-path/rg"} {
		p := filepath.Join(filepath.Join(bin, ".."), rel)
		if _, err := os.Stat(p); err != nil {
			t.Fatalf("配套文件缺失 %s: %v (base=%s)", p, err, base)
		}
	}
}

func TestIntegrityMismatchRejected(t *testing.T) {
	triple := "x86_64-unknown-linux-musl"
	srv, triple := newFakeRegistry(t, triple)
	m := newTestManager(t, srv, triple)
	// 篡改 registry 返回的 integrity。
	tgz, _ := buildVendorTarball(t, "0.180.0", triple)
	var badSrv *httptest.Server
	badSrv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, ".tgz") {
			w.Write(tgz)
			return
		}
		json.NewEncoder(w).Encode(map[string]any{
			"version": "0.180.0-linux-x64",
			"dist":    map[string]any{"tarball": badSrv.URL + "/pkg.tgz", "integrity": "sha512-AAAA"},
		})
	}))
	defer badSrv.Close()
	m.registries[SourceOfficial] = badSrv.URL

	_ = m.StartInstall("0.180.0", SourceOfficial)
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		st := m.Status()
		if st.Job != nil && st.Job.Phase == PhaseError {
			if !strings.Contains(st.Job.Error, "完整性校验失败") {
				t.Fatalf("错误原因不对: %s", st.Job.Error)
			}
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatal("应因完整性校验失败而进入 error 状态")
}
