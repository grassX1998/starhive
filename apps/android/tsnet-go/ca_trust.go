package tsnetbridge

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"tailscale.com/net/bakedroots"
)

const (
	maxCACertBytes      = 256 * 1024
	bootstrapCATimeout  = 15 * time.Second
	bootstrapCAPath     = "/bootstrap/ca.crt"
	managedCACertSuffix = "ca.crt"
)

var (
	bakedRootsMu       sync.Mutex
	installedCARootSet = make(map[[sha256.Size]byte]struct{})
)

// installCAToBakedRoots appends a verified private CA PEM into Tailscale's bakedroots pool.
// Go's crypto/x509 loads SSL_CERT_FILE only once per process (sync.Once), so hot-switching
// clusters or re-pairing with a different private CA in the same process would otherwise fail
// TLS verification until the Android process is killed. Tailscale's tlsdial.Config always
// checks bakedroots.Get() as a verification pool, making same-process CA rotation reliable.
func installCAToBakedRoots(pemBytes []byte) error {
	if len(pemBytes) == 0 {
		return errors.New("CA certificate PEM is empty")
	}
	sum := sha256.Sum256(pemBytes)
	bakedRootsMu.Lock()
	defer bakedRootsMu.Unlock()
	if _, exists := installedCARootSet[sum]; exists {
		return nil
	}
	pool := bakedroots.Get()
	if pool == nil || !pool.AppendCertsFromPEM(pemBytes) {
		return errors.New("failed to append verified CA certificate to tlsdial trust pool")
	}
	installedCARootSet[sum] = struct{}{}
	return nil
}

// parseSHA256Digest decodes a 32-byte SHA-256 digest in hex (64 chars), base64url, or standard base64.
func parseSHA256Digest(raw string) ([]byte, error) {
	s := strings.TrimSpace(raw)
	s = strings.TrimPrefix(s, "sha256:")
	s = strings.TrimPrefix(s, "SHA256:")
	if s == "" {
		return nil, errors.New("empty sha256 digest")
	}

	if len(s) == 64 {
		if b, err := hex.DecodeString(s); err == nil && len(b) == sha256.Size {
			return b, nil
		}
	}

	decoders := []*base64.Encoding{
		base64.RawURLEncoding,
		base64.URLEncoding,
		base64.RawStdEncoding,
		base64.StdEncoding,
	}
	for _, enc := range decoders {
		if b, err := enc.DecodeString(s); err == nil && len(b) == sha256.Size {
			return b, nil
		}
	}

	return nil, errors.New("expected 32-byte SHA-256 digest in hex, base64url, or base64")
}

// parseSPKIPin validates and decodes a "sha256//<base64>" SPKI pin into its 32-byte digest.
func parseSPKIPin(pin string) ([]byte, error) {
	trimmed := strings.TrimSpace(pin)
	if !spkiPinPattern.MatchString(trimmed) {
		return nil, fmt.Errorf("invalid SPKI pin format: %q", pin)
	}
	b64 := strings.TrimPrefix(trimmed, "sha256//")
	decoded, err := base64.StdEncoding.DecodeString(b64)
	if err != nil {
		decoded, err = base64.RawStdEncoding.DecodeString(b64)
	}
	if err != nil || len(decoded) != sha256.Size {
		return nil, fmt.Errorf("invalid SPKI pin base64 digest: %q", pin)
	}
	return decoded, nil
}

// computeCertSPKIPin computes the canonical "sha256//<base64>" SPKI pin of an X.509 certificate.
func computeCertSPKIPin(cert *x509.Certificate) string {
	sum := sha256.Sum256(cert.RawSubjectPublicKeyInfo)
	return "sha256//" + base64.StdEncoding.EncodeToString(sum[:])
}

// parseCACertPool parses one or more PEM-encoded X.509 certificates into a CertPool.
func parseCACertPool(pemBytes []byte) (*x509.CertPool, []*x509.Certificate, error) {
	if len(pemBytes) == 0 {
		return nil, nil, errors.New("CA certificate PEM is empty")
	}
	pool := x509.NewCertPool()
	var certs []*x509.Certificate
	rest := pemBytes
	for {
		var block *pem.Block
		block, rest = pem.Decode(rest)
		if block == nil {
			break
		}
		if block.Type != "CERTIFICATE" {
			continue
		}
		cert, err := x509.ParseCertificate(block.Bytes)
		if err != nil {
			return nil, nil, fmt.Errorf("invalid X.509 certificate in CA PEM: %w", err)
		}
		pool.AddCert(cert)
		certs = append(certs, cert)
	}
	if len(certs) == 0 {
		return nil, nil, errors.New("no valid CERTIFICATE blocks found in CA PEM")
	}
	return pool, certs, nil
}

// verifyCAFingerprint validates that pemBytes contains valid X.509 certificate(s) and
// matches expectedSha256 (either the X.509 DER SHA-256 of a certificate or the raw PEM SHA-256).
func verifyCAFingerprint(pemBytes []byte, expectedSha256 string) (*x509.CertPool, error) {
	expected, err := parseSHA256Digest(expectedSha256)
	if err != nil {
		return nil, fmt.Errorf("invalid expected caSha256: %w", err)
	}
	pool, certs, err := parseCACertPool(pemBytes)
	if err != nil {
		return nil, err
	}

	pemSum := sha256.Sum256(pemBytes)
	if subtle.ConstantTimeCompare(pemSum[:], expected) == 1 {
		return pool, nil
	}
	for _, cert := range certs {
		derSum := sha256.Sum256(cert.Raw)
		if subtle.ConstantTimeCompare(derSum[:], expected) == 1 {
			return pool, nil
		}
	}
	return nil, errors.New("CA certificate SHA-256 fingerprint mismatch")
}

// buildPinnedTLSConfig creates a tls.Config that strictly enforces leaf SPKI pinning
// via VerifyPeerCertificate without trusting unpinned certificates.
func buildPinnedTLSConfig(serverName, controlPin string) (*tls.Config, error) {
	expectedSPKI, err := parseSPKIPin(controlPin)
	if err != nil {
		return nil, err
	}
	// Go's standard VerifyPeerCertificate hook requires bypassing default system-root
	// verification for self-signed bootstrap endpoints; security is enforced unconditionally
	// by constant-time SPKI pin verification on the presented leaf certificate.
	cfg := &tls.Config{
		MinVersion: tls.VersionTLS12,
		ServerName: serverName,
		RootCAs:    x509.NewCertPool(),
		VerifyPeerCertificate: func(rawCerts [][]byte, _ [][]*x509.Certificate) error {
			if len(rawCerts) == 0 {
				return errors.New("server presented no TLS certificates")
			}
			leaf, err := x509.ParseCertificate(rawCerts[0])
			if err != nil {
				return fmt.Errorf("failed to parse server leaf certificate: %w", err)
			}
			actual := sha256.Sum256(leaf.RawSubjectPublicKeyInfo)
			if subtle.ConstantTimeCompare(actual[:], expectedSPKI) != 1 {
				return errors.New("control plane TLS SPKI pin mismatch")
			}
			return nil
		},
	}
	// Bypass only the default system-CA chain check so VerifyPeerCertificate enforces SPKI pinning.
	cfg.InsecureSkipVerify = true
	return cfg, nil
}

// fetchBootstrapCA downloads /bootstrap/ca.crt over an SPKI-pinned TLS connection
// and verifies its SHA-256 fingerprint before returning the PEM bytes.
func fetchBootstrapCA(ctx context.Context, cfg tsnetConfig) ([]byte, *x509.CertPool, error) {
	if cfg.ControlPin == "" || cfg.CASha256 == "" {
		return nil, nil, errors.New("controlPin and caSha256 are required to fetch bootstrap CA")
	}

	tlsCfg, err := buildPinnedTLSConfig(cfg.ControlHost, cfg.ControlPin)
	if err != nil {
		return nil, nil, err
	}

	dialHost := cfg.ControlHost
	if cfg.ControlIP != "" {
		dialHost = cfg.ControlIP
	}
	targetAddr := net.JoinHostPort(dialHost, strconv.Itoa(cfg.ControlPort))
	dialer := &net.Dialer{Timeout: bootstrapCATimeout}

	transport := &http.Transport{
		TLSClientConfig: tlsCfg,
		DialContext: func(dialCtx context.Context, network, _ string) (net.Conn, error) {
			return dialer.DialContext(dialCtx, network, targetAddr)
		},
	}
	defer transport.CloseIdleConnections()

	client := &http.Client{
		Transport: transport,
		Timeout:   bootstrapCATimeout,
	}

	reqURL := fmt.Sprintf("https://%s:%d%s", cfg.ControlHost, cfg.ControlPort, bootstrapCAPath)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, reqURL, nil)
	if err != nil {
		return nil, nil, fmt.Errorf("failed to build bootstrap CA request: %w", err)
	}
	req.Host = cfg.ControlHost

	resp, err := client.Do(req)
	if err != nil {
		return nil, nil, fmt.Errorf("failed to fetch bootstrap CA: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return nil, nil, fmt.Errorf("bootstrap CA endpoint returned HTTP %d", resp.StatusCode)
	}

	limited := io.LimitReader(resp.Body, maxCACertBytes+1)
	pemBytes, err := io.ReadAll(limited)
	if err != nil {
		return nil, nil, fmt.Errorf("failed to read bootstrap CA response: %w", err)
	}
	if len(pemBytes) > maxCACertBytes {
		return nil, nil, errors.New("bootstrap CA response exceeds maximum allowed size")
	}

	pool, err := verifyCAFingerprint(pemBytes, cfg.CASha256)
	if err != nil {
		return nil, nil, err
	}
	return pemBytes, pool, nil
}

// resolveAndInstallCA ensures a verified CA certificate is persisted on disk and
// injects it into Go's crypto/x509 trust store via SSL_CERT_FILE.
func resolveAndInstallCA(ctx context.Context, cfg tsnetConfig) (string, *x509.CertPool, error) {
	if err := os.MkdirAll(cfg.StateDir, 0o700); err != nil {
		return "", nil, fmt.Errorf("failed to create stateDir: %w", err)
	}

	targetPath := cfg.CACertPath
	if targetPath == "" {
		targetPath = filepath.Join(cfg.StateDir, managedCACertSuffix)
	}

	// 1. Reuse existing local CA file if present and valid (and matches caSha256 if provided).
	if raw, err := os.ReadFile(targetPath); err == nil && len(raw) > 0 {
		var pool *x509.CertPool
		if cfg.CASha256 != "" {
			pool, err = verifyCAFingerprint(raw, cfg.CASha256)
		} else {
			pool, _, err = parseCACertPool(raw)
		}
		if err == nil {
			if err := os.Setenv("SSL_CERT_FILE", targetPath); err != nil {
				return "", nil, fmt.Errorf("failed to set SSL_CERT_FILE: %w", err)
			}
			if err := installCAToBakedRoots(raw); err != nil {
				return "", nil, err
			}
			return targetPath, pool, nil
		}
		// If caller explicitly passed caCertPath and it failed validation, fail closed.
		if cfg.CACertPath != "" && (cfg.ControlPin == "" || cfg.CASha256 == "") {
			return "", nil, fmt.Errorf("local caCertPath verification failed: %w", err)
		}
	} else if cfg.CACertPath != "" && (cfg.ControlPin == "" || cfg.CASha256 == "") {
		return "", nil, fmt.Errorf("failed to read caCertPath %q: %w", cfg.CACertPath, err)
	}

	// 2. Fetch via SPKI-pinned TLS + SHA-256 verification when bootstrap credentials are provided.
	if cfg.ControlPin != "" && cfg.CASha256 != "" {
		pemBytes, pool, err := fetchBootstrapCA(ctx, cfg)
		if err != nil {
			return "", nil, err
		}
		if err := writeFileAtomic(targetPath, pemBytes, 0o600); err != nil {
			return "", nil, fmt.Errorf("failed to persist verified CA cert: %w", err)
		}
		if err := os.Setenv("SSL_CERT_FILE", targetPath); err != nil {
			return "", nil, fmt.Errorf("failed to set SSL_CERT_FILE: %w", err)
		}
		if err := installCAToBakedRoots(pemBytes); err != nil {
			return "", nil, err
		}
		return targetPath, pool, nil
	}

	// 3. No custom CA configured; use default system roots.
	return "", nil, nil
}

func writeFileAtomic(path string, data []byte, perm os.FileMode) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".ca-*.tmp")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	defer func() {
		if tmpName != "" {
			_ = os.Remove(tmpName)
		}
	}()
	if err := tmp.Chmod(perm); err != nil {
		_ = tmp.Close()
		return err
	}
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpName, path); err != nil {
		return err
	}
	tmpName = ""
	return nil
}
