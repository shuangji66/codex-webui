package codexbin

import (
	"archive/tar"
	"compress/gzip"
	"context"
	"crypto/sha512"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"strings"
	"time"
)

const maxFileBytes = 1 << 30 // 单个文件最大 1 GiB

type distInfo struct {
	Tarball   string `json:"tarball"`
	Integrity string `json:"integrity"`
	Size      int64  `json:"size"`
}

type manifest struct {
	Name    string   `json:"name"`
	Version string   `json:"version"`
	Dist    distInfo `json:"dist"`
}

// install 下载 `@openai/codex@<version>-<platform>` tarball，流式解出完整 vendor 树到临时目录，
// 校验 sha512 与可执行文件 --version 后原子 rename 到 `<root>/<version>`。
func (m *Manager) install(ctx context.Context, version, source string) error {
	man, err := m.fetchManifest(ctx, source, version+"-"+m.platform)
	if err != nil {
		return err
	}
	if man.Dist.Integrity == "" {
		return errors.New("codexbin: registry 未提供 dist.integrity，拒绝安装未校验的二进制")
	}
	tarball, err := resolveTarball(m.registries[source], man.Dist.Tarball)
	if err != nil {
		return err
	}
	man.Dist.Tarball = tarball

	stage, err := os.MkdirTemp(m.root, ".stage-")
	if err != nil {
		return fmt.Errorf("codexbin: 创建临时目录失败: %w", err)
	}
	defer os.RemoveAll(stage)

	// 在 stage 下解出 vendor/<triple>/... 结构。
	m.setPhase(PhaseDownloading)
	if err := m.downloadAndExtractVendor(ctx, man, stage); err != nil {
		return err
	}
	m.setPhase(PhaseExtracting)

	bin := filepath.Join(stage, "vendor", m.triple, "bin", "codex")
	// 确保 bin/ 下可执行文件具备可执行位（tar 里 mode 一般已带，补一次保险）。
	_ = filepath.WalkDir(filepath.Join(stage, "vendor"), func(p string, d os.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return nil
		}
		// 保留普通文件权限；bin/ 与 codex-path/ 下的工具统一 0755
		rel, _ := filepath.Rel(stage, p)
		if strings.Contains(rel, "/bin/") || strings.Contains(rel, "/codex-path/") || strings.HasSuffix(rel, "/bwrap") {
			_ = os.Chmod(p, 0o755)
		}
		return nil
	})

	m.setPhase(PhaseVerifying)
	vctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	out, err := exec.CommandContext(vctx, bin, "--version").CombinedOutput()
	if err != nil {
		return fmt.Errorf("codexbin: 下载的 codex 无法运行: %v；输出: %s", err, tailText(string(out), 300))
	}
	if !strings.Contains(string(out), version) {
		return fmt.Errorf("codexbin: 版本不匹配，期望 %s，--version 输出 %q", version, strings.TrimSpace(string(out)))
	}

	if err := os.Chmod(stage, 0o755); err != nil {
		return err
	}
	final := filepath.Join(m.root, version)
	_ = os.RemoveAll(final)
	if err := os.Rename(stage, final); err != nil {
		return fmt.Errorf("codexbin: 落盘版本目录失败: %w", err)
	}
	return nil
}

func (m *Manager) fetchManifest(ctx context.Context, source, fullVer string) (manifest, error) {
	reg := strings.TrimRight(m.registries[source], "/")
	url := fmt.Sprintf("%s/@openai%%2fcodex/%s", reg, fullVer)
	var man manifest
	if err := m.getJSON(ctx, url, &man); err != nil {
		return manifest{}, err
	}
	if man.Version != fullVer {
		return manifest{}, fmt.Errorf("codexbin: registry 返回版本 %s，与请求 %s 不符", man.Version, fullVer)
	}
	if man.Dist.Tarball == "" {
		return manifest{}, errors.New("codexbin: registry 没有返回 tarball 地址")
	}
	return man, nil
}

func resolveTarball(registry, raw string) (string, error) {
	raw = strings.TrimSpace(raw)
	if strings.HasPrefix(raw, "//") {
		return "", errors.New("codexbin: tarball 地址不能是协议相对地址")
	}
	u, err := url.Parse(raw)
	if err != nil {
		return "", fmt.Errorf("codexbin: 解析 tarball 地址失败: %w", err)
	}
	if !u.IsAbs() {
		base := strings.TrimRight(registry, "/")
		// 按源前缀拼接（华为云等镜像带 /repository/npm 子路径）。
		full := base
		if strings.HasPrefix(raw, "/") {
			full += raw
		} else {
			full += "/" + raw
		}
		u, err = url.Parse(full)
		if err != nil {
			return "", fmt.Errorf("codexbin: 解析相对 tarball 地址失败: %w", err)
		}
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return "", fmt.Errorf("codexbin: tarball 地址必须是 http/https: %q", u.Scheme)
	}
	base, err := url.Parse(strings.TrimSpace(registry))
	if err != nil || base.Host == "" || !strings.EqualFold(u.Host, base.Host) {
		return "", fmt.Errorf("codexbin: tarball 主机 %q 与下载源主机不一致，拒绝下载", u.Host)
	}
	return u.String(), nil
}

// downloadAndExtractVendor 流式读取 tarball，把 `package/vendor/` 下的所有普通文件
// 解到 `<stage>/vendor/`（去掉 `package/` 前缀），同时计算整个压缩包的 sha512。
func (m *Manager) downloadAndExtractVendor(ctx context.Context, man manifest, stage string) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, man.Dist.Tarball, nil)
	if err != nil {
		return err
	}
	resp, err := m.client.Do(req)
	if err != nil {
		return fmt.Errorf("codexbin: 下载失败: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("codexbin: 下载返回 HTTP %d", resp.StatusCode)
	}
	m.addProgress(0, resp.ContentLength)

	hash := sha512.New()
	pr := &progressReader{r: resp.Body, m: m}
	stream := io.TeeReader(pr, hash)
	gz, err := gzip.NewReader(stream)
	if err != nil {
		return fmt.Errorf("codexbin: 解压失败（不是 gzip 包）: %w", err)
	}
	defer gz.Close()

	tr := tar.NewReader(gz)
	foundBin := false
	for {
		hdr, err := tr.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return fmt.Errorf("codexbin: 读取 tar 失败: %w", err)
		}
		if hdr.Typeflag != tar.TypeReg && hdr.Typeflag != tar.TypeDir {
			continue // 跳过软链接等特殊条目，避免越界
		}
		clean := path.Clean(hdr.Name)
		const prefix = "package/vendor/"
		if !strings.HasPrefix(clean, prefix) {
			continue
		}
		rel := strings.TrimPrefix(clean, "package/")
		if rel == "vendor" || strings.Contains(rel, "..") {
			continue
		}
		dst := filepath.Join(stage, filepath.FromSlash(rel))
		// 防 zip-slip：确认目标路径仍在 stage/vendor 下。
		vendorRoot := filepath.Join(stage, "vendor")
		if dst != vendorRoot && !strings.HasPrefix(dst, vendorRoot+string(filepath.Separator)) {
			return errors.New("codexbin: 压缩包内路径越界")
		}

		if hdr.Typeflag == tar.TypeDir {
			if err := os.MkdirAll(dst, 0o755); err != nil {
				return err
			}
			continue
		}
		if hdr.Size <= 0 || hdr.Size > maxFileBytes {
			return fmt.Errorf("codexbin: 文件 %s 大小异常（%d 字节）", clean, hdr.Size)
		}
		if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
			return err
		}
		mode := os.FileMode(0o644)
		if hdr.FileInfo().Mode()&0o111 != 0 {
			mode = 0o755
		}
		f, err := os.OpenFile(dst, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, mode)
		if err != nil {
			return err
		}
		_, copyErr := io.CopyN(f, tr, hdr.Size)
		_ = f.Close()
		if copyErr != nil {
			return fmt.Errorf("codexbin: 写出文件 %s 失败: %w", clean, copyErr)
		}
		if rel == "vendor/"+m.triple+"/bin/codex" {
			foundBin = true
		}
	}

	// tar 读完后把 stream 剩余部分读完，确保 sha512 覆盖完整压缩包。
	if _, err := io.Copy(io.Discard, stream); err != nil {
		return err
	}
	if !foundBin {
		return fmt.Errorf("codexbin: 压缩包里找不到 vendor/%s/bin/codex", m.triple)
	}
	got := "sha512-" + base64.StdEncoding.EncodeToString(hash.Sum(nil))
	if got != man.Dist.Integrity {
		return fmt.Errorf("codexbin: 完整性校验失败（期望 %s，实际 %s）", man.Dist.Integrity, got)
	}
	return nil
}

type progressReader struct {
	r io.Reader
	m *Manager
}

func (p *progressReader) Read(b []byte) (int, error) {
	n, err := p.r.Read(b)
	if n > 0 {
		p.m.addProgress(int64(n), 0)
	}
	return n, err
}

func tailText(s string, n int) string {
	s = strings.TrimSpace(s)
	if len(s) <= n {
		return s
	}
	return "…" + s[len(s)-n:]
}

// PlatformString 供单测断言用。
func PlatformString() string { p, _ := platformInfo(); return p }
