package tsnetbridge

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/netip"
	"net/url"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
)

const (
	defaultHostname         = "starhive-android"
	defaultControlPort      = 8444
	defaultStartupTimeoutMs = 30000
	minStartupTimeoutMs     = 1000
	maxStartupTimeoutMs     = 120000
)

var (
	dnsHostPattern = regexp.MustCompile(`^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$`)
	spkiPinPattern = regexp.MustCompile(`^sha256//[A-Za-z0-9+/]{43}=?$`)
)

// tsnetConfig defines the JSON configuration passed to Start(configJson).
type tsnetConfig struct {
	StateDir         string `json:"stateDir"`
	Hostname         string `json:"hostname,omitempty"`
	ControlHost      string `json:"controlHost,omitempty"`
	ControlIP        string `json:"controlIp,omitempty"`
	ControlPort      int    `json:"controlPort,omitempty"`
	ControlURL       string `json:"controlUrl,omitempty"`
	ControlPin       string `json:"controlPin,omitempty"`
	CASha256         string `json:"caSha256,omitempty"`
	CACertPath       string `json:"caCertPath,omitempty"`
	AuthKey          string `json:"authKey,omitempty"`
	Ephemeral        bool   `json:"ephemeral,omitempty"`
	StartupTimeoutMs int    `json:"startupTimeoutMs,omitempty"`
}

// tsnetStatus is serialized and returned by StatusJson().
type tsnetStatus struct {
	Running          bool     `json:"running"`
	State            string   `json:"state"`
	ProxyHost        string   `json:"proxyHost,omitempty"`
	ProxyPort        int      `json:"proxyPort,omitempty"`
	ProxyUser        string   `json:"proxyUser,omitempty"`
	ProxyPassword    string   `json:"proxyPassword,omitempty"`
	TailnetIP        string   `json:"tailnetIp,omitempty"`
	TailnetIPs       []string `json:"tailnetIps,omitempty"`
	BackendState     string   `json:"backendState,omitempty"`
	Health           []string `json:"health,omitempty"`
	LastControlError string   `json:"lastControlError,omitempty"`
	ClientCapVersion int      `json:"clientCapVersion,omitempty"`
	ControlURL       string   `json:"controlUrl,omitempty"`
	CACertPath       string   `json:"caCertPath,omitempty"`
	LastError        string   `json:"lastError,omitempty"`
}

// parseAndValidateConfig decodes and validates a Start() JSON payload.
func parseAndValidateConfig(raw string) (tsnetConfig, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return tsnetConfig{}, errors.New("tsnet config JSON is required")
	}
	var cfg tsnetConfig
	if err := json.Unmarshal([]byte(trimmed), &cfg); err != nil {
		return tsnetConfig{}, fmt.Errorf("invalid tsnet config JSON: %w", err)
	}
	if err := cfg.normalizeAndValidate(); err != nil {
		return tsnetConfig{}, err
	}
	return cfg, nil
}

// normalizeAndValidate fills safe defaults and validates every security-relevant field.
func (c *tsnetConfig) normalizeAndValidate() error {
	c.StateDir = strings.TrimSpace(c.StateDir)
	if c.StateDir == "" {
		return errors.New("stateDir is required")
	}
	c.StateDir = filepath.Clean(c.StateDir)

	c.Hostname = strings.TrimSpace(c.Hostname)
	if c.Hostname == "" {
		c.Hostname = defaultHostname
	}

	c.ControlURL = strings.TrimSpace(c.ControlURL)
	c.ControlHost = strings.TrimSpace(strings.TrimSuffix(c.ControlHost, "."))
	c.ControlIP = strings.TrimSpace(c.ControlIP)
	c.ControlPin = strings.TrimSpace(c.ControlPin)
	c.CASha256 = strings.TrimSpace(c.CASha256)
	c.CACertPath = strings.TrimSpace(c.CACertPath)
	c.AuthKey = strings.TrimSpace(c.AuthKey)

	if c.ControlURL != "" {
		u, err := url.Parse(c.ControlURL)
		if err != nil {
			return fmt.Errorf("invalid controlUrl: %w", err)
		}
		if u.Scheme != "https" {
			return fmt.Errorf("controlUrl must use https scheme, got %q", u.Scheme)
		}
		host := strings.TrimSpace(u.Hostname())
		if host == "" {
			return errors.New("controlUrl host is empty")
		}
		if c.ControlHost == "" {
			c.ControlHost = strings.TrimSuffix(host, ".")
		}
		if c.ControlPort == 0 {
			if pStr := u.Port(); pStr != "" {
				p, err := strconv.Atoi(pStr)
				if err != nil {
					return fmt.Errorf("invalid controlUrl port: %w", err)
				}
				c.ControlPort = p
			} else {
				c.ControlPort = 443
			}
		}
	}

	if c.ControlHost == "" {
		return errors.New("controlHost or controlUrl is required")
	}
	if _, err := netip.ParseAddr(c.ControlHost); err != nil {
		if !dnsHostPattern.MatchString(c.ControlHost) {
			return fmt.Errorf("invalid controlHost %q", c.ControlHost)
		}
	}

	if c.ControlPort == 0 {
		c.ControlPort = defaultControlPort
	}
	if c.ControlPort < 1 || c.ControlPort > 65535 {
		return fmt.Errorf("controlPort out of range: %d", c.ControlPort)
	}

	if c.ControlIP != "" {
		addr, err := netip.ParseAddr(c.ControlIP)
		if err != nil {
			return fmt.Errorf("invalid controlIp %q: %w", c.ControlIP, err)
		}
		c.ControlIP = addr.Unmap().String()
	}

	if c.ControlURL == "" {
		c.ControlURL = fmt.Sprintf("https://%s:%d", c.ControlHost, c.ControlPort)
	}

	if c.ControlPin != "" && !spkiPinPattern.MatchString(c.ControlPin) {
		return fmt.Errorf("invalid controlPin format (expected sha256//<base64>): %q", c.ControlPin)
	}

	if c.CASha256 != "" {
		if _, err := parseSHA256Digest(c.CASha256); err != nil {
			return fmt.Errorf("invalid caSha256: %w", err)
		}
	}

	if c.StartupTimeoutMs == 0 {
		c.StartupTimeoutMs = defaultStartupTimeoutMs
	}
	if c.StartupTimeoutMs < minStartupTimeoutMs || c.StartupTimeoutMs > maxStartupTimeoutMs {
		return fmt.Errorf("startupTimeoutMs must be between %d and %d", minStartupTimeoutMs, maxStartupTimeoutMs)
	}

	return nil
}
