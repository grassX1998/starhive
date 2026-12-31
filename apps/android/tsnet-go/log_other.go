//go:build !android

package tsnetbridge

import "log"

func writePlatformLog(level, tag, msg string) {
	log.Printf("[%s] %s: %s", tag, level, msg)
}
