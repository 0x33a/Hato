package release

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

const maxDownloadBytes = 1 << 30 // 1 GiB cap

// GitHubRelease represents a parsed GitHub Release API response.
type GitHubRelease struct {
	TagName     string        `json:"tag_name"`
	Name        string        `json:"name"`
	HTMLURL     string        `json:"html_url"`
	PublishedAt string        `json:"published_at"`
	Prerelease  bool          `json:"prerelease"`
	Body        string        `json:"body"`
	Assets      []GitHubAsset `json:"assets"`
}

// GitHubAsset represents a single downloadable file attached to a GitHub Release.
type GitHubAsset struct {
	Name               string `json:"name"`
	Size               int64  `json:"size"`
	BrowserDownloadURL string `json:"browser_download_url"`
}

// RemoteReleaseInfo summarizes a resolved downloadable release & matched platform asset.
type RemoteReleaseInfo struct {
	Channel        string `json:"channel"`
	Tag            string `json:"tag"`
	Version        string `json:"version"`
	PublishedAt    string `json:"published_at"`
	ReleaseURL     string `json:"release_url"`
	AssetName      string `json:"asset_name,omitempty"`
	AssetURL       string `json:"asset_url,omitempty"`
	AssetSize      int64  `json:"asset_size,omitempty"`
	ChecksumsURL   string `json:"checksums_url,omitempty"`
	IsBinaryBundle bool   `json:"is_binary_bundle"`
	NotesPreview   string `json:"notes_preview,omitempty"`
}

// GitHubClient queries GitHub Releases and streams verified release artifacts.
type GitHubClient struct {
	APIBase    string
	Repo       string
	HTTPClient *http.Client
	UserAgent  string
}

// NewGitHubClient creates a client configured for repo (e.g. "0x33a/Hato").
func NewGitHubClient(apiBase, repo string) *GitHubClient {
	if strings.TrimSpace(apiBase) == "" {
		apiBase = "https://api.github.com"
	}
	if strings.TrimSpace(repo) == "" {
		repo = "0x33a/Hato"
	}
	return &GitHubClient{
		APIBase: strings.TrimRight(apiBase, "/"),
		Repo:    strings.Trim(repo, "/"),
		HTTPClient: &http.Client{
			Timeout: 5 * time.Minute,
		},
		UserAgent: "hatod-updater/1.0",
	}
}

// FetchRelease queries GitHub Releases for a specific tag or channel ("stable" / "nightly").
func (c *GitHubClient) FetchRelease(ctx context.Context, channel, tag string) (RemoteReleaseInfo, error) {
	channel = strings.ToLower(strings.TrimSpace(channel))
	if channel == "" {
		channel = "stable"
	}
	tag = strings.TrimSpace(tag)

	var endpoint string
	switch {
	case tag != "":
		endpoint = fmt.Sprintf("%s/repos/%s/releases/tags/%s", c.APIBase, c.Repo, tag)
	case channel == "nightly":
		endpoint = fmt.Sprintf("%s/repos/%s/releases/tags/nightly", c.APIBase, c.Repo)
	default:
		endpoint = fmt.Sprintf("%s/repos/%s/releases/latest", c.APIBase, c.Repo)
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return RemoteReleaseInfo{}, err
	}
	req.Header.Set("Accept", "application/vnd.github+json")
	req.Header.Set("User-Agent", c.UserAgent)

	resp, err := c.HTTPClient.Do(req)
	if err != nil {
		return RemoteReleaseInfo{}, fmt.Errorf("fetch release metadata from %s: %w", endpoint, err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return RemoteReleaseInfo{}, fmt.Errorf("github api %s returned HTTP %d: %s", endpoint, resp.StatusCode, strings.TrimSpace(string(body)))
	}

	var rel GitHubRelease
	if err := json.NewDecoder(resp.Body).Decode(&rel); err != nil {
		return RemoteReleaseInfo{}, fmt.Errorf("decode github release json: %w", err)
	}

	info := RemoteReleaseInfo{
		Channel:      channel,
		Tag:          strings.TrimSpace(rel.TagName),
		Version:      NormalizeVersion(rel.TagName),
		PublishedAt:  rel.PublishedAt,
		ReleaseURL:   rel.HTMLURL,
		NotesPreview: summarizeNotes(rel.Body),
	}

	asset, isBin, checksums := selectPlatformAsset(rel.TagName, rel.Assets, runtime.GOOS, runtime.GOARCH)
	if asset != nil {
		info.AssetName = asset.Name
		info.AssetURL = asset.BrowserDownloadURL
		info.AssetSize = asset.Size
		info.IsBinaryBundle = isBin
	}
	if checksums != nil {
		info.ChecksumsURL = checksums.BrowserDownloadURL
	}
	return info, nil
}

// DownloadFile downloads url to dstPath with a safety size limit.
func (c *GitHubClient) DownloadFile(ctx context.Context, url, dstPath string) error {
	if err := os.MkdirAll(filepath.Dir(dstPath), 0o755); err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return err
	}
	req.Header.Set("User-Agent", c.UserAgent)

	resp, err := c.HTTPClient.Do(req)
	if err != nil {
		return fmt.Errorf("download %s: %w", url, err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("download %s returned HTTP %d", url, resp.StatusCode)
	}

	out, err := os.OpenFile(dstPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	n, copyErr := io.Copy(out, io.LimitReader(resp.Body, maxDownloadBytes+1))
	closeErr := out.Close()
	if copyErr != nil {
		_ = os.Remove(dstPath)
		return copyErr
	}
	if closeErr != nil {
		_ = os.Remove(dstPath)
		return closeErr
	}
	if n > maxDownloadBytes {
		_ = os.Remove(dstPath)
		return errors.New("downloaded file exceeded safety size limit")
	}
	return nil
}

// FetchExpectedSHA256 downloads SHA256SUMS and extracts the expected hex hash for assetName.
func (c *GitHubClient) FetchExpectedSHA256(ctx context.Context, checksumsURL, assetName string) (string, error) {
	if strings.TrimSpace(checksumsURL) == "" {
		return "", errors.New("release does not provide SHA256SUMS asset")
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, checksumsURL, nil)
	if err != nil {
		return "", err
	}
	req.Header.Set("User-Agent", c.UserAgent)

	resp, err := c.HTTPClient.Do(req)
	if err != nil {
		return "", fmt.Errorf("fetch SHA256SUMS: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("fetch SHA256SUMS returned HTTP %d", resp.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return "", err
	}
	sums := ParseSHA256Sums(body)
	hash, ok := sums[filepath.Base(assetName)]
	if !ok {
		return "", fmt.Errorf("SHA256SUMS does not contain entry for %q", assetName)
	}
	return hash, nil
}

func selectPlatformAsset(tag string, assets []GitHubAsset, goos, goarch string) (selected *GitHubAsset, isBinary bool, checksums *GitHubAsset) {
	archAliases := []string{goarch}
	switch goarch {
	case "amd64":
		archAliases = []string{"x64", "amd64", "x86_64"}
	case "arm64":
		archAliases = []string{"arm64", "aarch64"}
	}

	byName := make(map[string]*GitHubAsset, len(assets))
	for i := range assets {
		a := &assets[i]
		byName[a.Name] = a
		if strings.EqualFold(a.Name, "SHA256SUMS") || strings.EqualFold(a.Name, "SHA256SUMS.txt") {
			checksums = a
		}
	}

	// Prefer platform-specific self-contained binary bundle: hato-<tag>-<os>-<arch>.tar.gz
	for _, arch := range archAliases {
		candidate := fmt.Sprintf("hato-%s-%s-%s.tar.gz", tag, goos, arch)
		if a, ok := byName[candidate]; ok {
			return a, true, checksums
		}
	}
	// Secondary scan by substring in case tag differs slightly from asset prefix.
	for i := range assets {
		name := strings.ToLower(assets[i].Name)
		if !strings.HasSuffix(name, ".tar.gz") {
			continue
		}
		for _, arch := range archAliases {
			token := fmt.Sprintf("-%s-%s.tar.gz", goos, arch)
			if strings.HasSuffix(name, token) {
				return &assets[i], true, checksums
			}
		}
	}
	// Fallback to platform-agnostic legacy source archive: hato-<tag>.tar.gz
	legacy := fmt.Sprintf("hato-%s.tar.gz", tag)
	if a, ok := byName[legacy]; ok {
		return a, false, checksums
	}
	return nil, false, checksums
}

func summarizeNotes(body string) string {
	lines := strings.Split(body, "\n")
	kept := make([]string, 0, 4)
	for _, line := range lines {
		t := strings.TrimSpace(line)
		if t == "" || strings.HasPrefix(t, "#") {
			continue
		}
		kept = append(kept, t)
		if len(kept) == 4 {
			break
		}
	}
	joined := strings.Join(kept, "\n")
	runes := []rune(joined)
	if len(runes) > 280 {
		return string(runes[:280]) + "..."
	}
	return joined
}
