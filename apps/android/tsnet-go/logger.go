package tsnetbridge

import (
	"fmt"
	"regexp"
	"strings"
	"sync"
)

const (
	logTag          = "StarhiveTsnet"
	maxLogMsgLength = 512
)

var (
	logSinkMu sync.RWMutex
	logSink   = writePlatformLog

	sensitiveKeyValueRe = regexp.MustCompile(`(?i)("?(?:authKey|preAuthKey|controlPin|pin|token|pollToken|password|proxyPassword|secret|authorization)"?\s*[:=]\s*)(?:"[^"]*"|[^\s,;}\]]+)`)
	sensitivePrefixRe   = regexp.MustCompile(`(?i)\b(?:hskey|tskey)-[A-Za-z0-9_-]+`)
	sensitiveSpkiPinRe  = regexp.MustCompile(`sha256//[A-Za-z0-9+/=]+`)
	sensitiveBearerRe   = regexp.MustCompile(`(?i)\b((?:Bearer|Basic)\s+)[A-Za-z0-9._~+/=-]+`)
)

// sanitizeLogText redacts sensitive credentials (authKey, preAuthKey, pin, token, password, Bearer)
// and normalizes whitespace before emitting any logcat or error string.
func sanitizeLogText(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return ""
	}
	// Redact scheme-prefixed auth tokens (Bearer/Basic) before key-value redaction so
	// "Authorization: Bearer <secret>" does not strip "Bearer" first and leave "<secret>".
	s = sensitiveBearerRe.ReplaceAllString(s, "${1}[REDACTED]")
	s = sensitiveKeyValueRe.ReplaceAllString(s, "${1}[REDACTED]")
	s = sensitivePrefixRe.ReplaceAllString(s, "[REDACTED]")
	s = sensitiveSpkiPinRe.ReplaceAllString(s, "sha256//[REDACTED]")
	s = strings.Join(strings.Fields(s), " ")
	if len(s) > maxLogMsgLength {
		s = s[:maxLogMsgLength] + "..."
	}
	return s
}

func logInfo(event, msg string) {
	emitLog("INFO", event, msg)
}

func logError(event, msg string) {
	emitLog("ERROR", event, msg)
}

func emitLog(level, event, msg string) {
	clean := sanitizeLogText(msg)
	formatted := event
	if clean != "" {
		formatted = fmt.Sprintf("%s: %s", event, clean)
	}
	logSinkMu.RLock()
	sink := logSink
	logSinkMu.RUnlock()
	if sink != nil {
		sink(level, logTag, formatted)
	}
}
