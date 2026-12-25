#define _GNU_SOURCE

#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/prctl.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

enum { REPORT_FD = 3, TERM_GRACE_MS = 250, CLEANUP_LIMIT_MS = 2000 };
static volatile sig_atomic_t stopping;

static void stop(int signal_number) {
    (void) signal_number;
    stopping = 1;
}

static long long monotonic_ms(void) {
    struct timespec now;
    if (clock_gettime(CLOCK_MONOTONIC, &now) == -1) {
        perror("clock_gettime");
        _exit(1);
    }
    return (long long) now.tv_sec * 1000 + now.tv_nsec / 1000000;
}

static int report(const char *kind, int code) {
    return dprintf(REPORT_FD, "%s %d\n", kind, code) < 0;
}

static int signal_children(int signal_number) {
    FILE *children = fopen("/proc/thread-self/children", "r");
    if (!children) return -1;

    // Unreaped direct children retain their PIDs. Only this thread reaps them.
    // Reparented descendants become direct children and are signaled on a
    // subsequent pass. waitpid(), rather than this list, confirms completion.
    int pid;
    int result = 0;
    int parsed;
    while ((parsed = fscanf(children, "%d", &pid)) == 1) {
        if (pid <= 0 || (kill(pid, signal_number) == -1 && errno != ESRCH)) {
            result = -1;
        }
    }
    if (parsed != EOF || ferror(children)) result = -1;
    fclose(children);
    return result;
}

int main(int argc, char **argv) {
    if (argc < 3) return report("start_failed", -1);
    char *end;
    errno = 0;
    const long long timeout = strtoll(argv[1], &end, 10);
    if (errno || *end != '\0' || timeout <= 0) return report("start_failed", -1);

    struct sigaction action = { .sa_handler = stop };
    struct sigaction reap = { .sa_handler = SIG_DFL };
    sigemptyset(&action.sa_mask);
    sigemptyset(&reap.sa_mask);
    if (sigaction(SIGCHLD, &reap, NULL) == -1 ||
        sigaction(SIGTERM, &action, NULL) == -1 ||
        prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) == -1 ||
        fcntl(REPORT_FD, F_SETFD, FD_CLOEXEC) == -1 ||
        signal_children(0) == -1) {
        perror("initialize job supervisor");
        return report("start_failed", -1);
    }

    const long long started = monotonic_ms();
    const pid_t leader = fork();
    if (leader == -1) {
        perror("fork just");
        return report("start_failed", -1);
    }
    if (leader == 0) {
        close(REPORT_FD);
        execvp(argv[2], &argv[2]);
        perror("exec just");
        _exit(127);
    }

    long long interrupted_at = 0;
    const char *interruption = NULL;
    const char *kind = "exit";
    int code = -1;
    while (1) {
        int status;
        const pid_t child = waitpid(-1, &status, WNOHANG | __WALL);
        if (child == leader) {
            if (WIFEXITED(status)) code = WEXITSTATUS(status);
            else if (WIFSIGNALED(status)) kind = "signal";
        }
        if (child == -1 && errno == ECHILD) {
            return report(interruption ? interruption : kind, code);
        }
        if (child == -1 && errno != EINTR) return report("cleanup_failed", -1);

        const long long now = monotonic_ms();
        if (!interruption && (stopping || now - started >= timeout)) {
            interruption = stopping ? "shutdown" : "timeout";
            interrupted_at = now;
        }
        if (interruption) {
            const long long elapsed = now - interrupted_at;
            if (elapsed >= CLEANUP_LIMIT_MS) return report("cleanup_failed", -1);
            const int signal_number = elapsed < TERM_GRACE_MS ? SIGTERM : SIGKILL;
            // Still retry after a failed signal/read. A child may exit on its
            // own, but only ECHILD permits another job to run.
            (void) signal_children(signal_number);
        }
        if (child <= 0) {
            const struct timespec pause = { .tv_nsec = 10000000 };
            nanosleep(&pause, NULL);
        }
    }
}
