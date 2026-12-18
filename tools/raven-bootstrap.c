// Preloaded into the stock dji_services_exec binary /system/bin/dji_glasses by the
// /vendor/raven_boot.rc init service. When our environment is present, it hands the
// process over to the Raven boot/start script in the same dji_services domain.
// Without RAVEN_N3_BOOT=1 it does nothing, so a stray LD_PRELOAD never affects stock.
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

__attribute__((constructor)) static void raven_bootstrap(void) {
    const char *flag = getenv("RAVEN_N3_BOOT");
    if (!flag || strcmp(flag, "1") != 0) return;
    const char *mode = getenv("RAVEN_BOOT_MODE");
    if (!mode || !*mode) mode = "boot";
    unsetenv("LD_PRELOAD");
    unsetenv("RAVEN_N3_BOOT");
    unsetenv("RAVEN_BOOT_MODE");
    execl("/system/bin/sh", "sh", "/data/raven/boot_main.sh", mode, (char *)NULL);
    int err = errno;
    char buf[160];
    int n = snprintf(buf, sizeof buf, "raven_bootstrap: exec /data/raven/boot_main.sh: %s\n", strerror(err));
    if (n > 0) {
        int fd = open("/data/raven/log/bootstrap.log", O_WRONLY | O_CREAT | O_APPEND, 0600);
        if (fd >= 0) { (void)!write(fd, buf, (size_t)n); close(fd); }
    }
    _exit(127);
}
