//go:build android

package tsnetbridge

/*
#cgo android LDFLAGS: -llog
#include <android/log.h>
#include <stdlib.h>
*/
import "C"
import "unsafe"

func writePlatformLog(level, tag, msg string) {
	prio := C.int(C.ANDROID_LOG_INFO)
	if level == "ERROR" {
		prio = C.int(C.ANDROID_LOG_ERROR)
	}
	cTag := C.CString(tag)
	cMsg := C.CString(msg)
	defer C.free(unsafe.Pointer(cTag))
	defer C.free(unsafe.Pointer(cMsg))
	C.__android_log_write(prio, cTag, cMsg)
}
