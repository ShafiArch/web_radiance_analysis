/* stubs for POSIX calls that wasm32-wasi lacks: the browser runs one program at a time */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <errno.h>
#include <fcntl.h>
#include <unistd.h>
#include <sys/types.h>

static unsigned long tmpcount = 0;

char *mktemp(char *t)
{
	size_t n = strlen(t);
	unsigned long v = ++tmpcount * 7919UL + 104729UL;
	while (n > 0 && t[n-1] == 'X') { t[--n] = "abcdefghijklmnopqrstuvwxyz0123456789"[v % 36]; v /= 36; }
	return t;
}
int mkstemp(char *t)
{
	char save[1024];
	int i;
	strncpy(save, t, sizeof(save)-1); save[sizeof(save)-1] = 0;
	for (i = 0; i < 100; i++) {
		int fd;
		strcpy(t, save);
		mktemp(t);
		fd = open(t, O_RDWR|O_CREAT|O_EXCL, 0600);
		if (fd >= 0) return fd;
		if (errno != EEXIST) return -1;
	}
	return -1;
}
uid_t getuid(void) { return 0; }
uid_t geteuid(void) { return 0; }
FILE *popen(const char *cmd, const char *mode) { (void)cmd; (void)mode; errno = ENOSYS; return NULL; }
int pclose(FILE *fp) { (void)fp; errno = ENOSYS; return -1; }
void tzset(void) {}
int dup(int fd) { (void)fd; errno = ENOSYS; return -1; }
int dup2(int o, int n) { if (o == n) return n; errno = ENOSYS; return -1; }
int pipe(int f[2]) { (void)f; errno = ENOSYS; return -1; }
pid_t fork(void) { errno = ENOSYS; return -1; }
pid_t vfork(void) { errno = ENOSYS; return -1; }
int execv(const char *p, char *const a[]) { (void)p; (void)a; errno = ENOSYS; return -1; }
int execvp(const char *p, char *const a[]) { (void)p; (void)a; errno = ENOSYS; return -1; }
int execl(const char *p, const char *a, ...) { (void)p; (void)a; errno = ENOSYS; return -1; }
int execlp(const char *p, const char *a, ...) { (void)p; (void)a; errno = ENOSYS; return -1; }
pid_t wait(int *s) { (void)s; errno = ECHILD; return -1; }
pid_t waitpid(pid_t p, int *s, int o) { (void)p; (void)s; (void)o; errno = ECHILD; return -1; }
int kill(pid_t p, int s) { (void)p; (void)s; errno = ENOSYS; return -1; }
unsigned alarm(unsigned s) { (void)s; return 0; }
int system(const char *c) { (void)c; errno = ENOSYS; return -1; }
int nice(int i) { (void)i; return 0; }
int setpgid(pid_t p, pid_t g) { (void)p; (void)g; return 0; }
pid_t getppid(void) { return 1; }
#include <pwd.h>
struct passwd *getpwuid(uid_t u) { (void)u; return NULL; }
struct passwd *getpwnam(const char *n) { (void)n; return NULL; }
int madvise(void *a, size_t l, int adv) { (void)a; (void)l; (void)adv; return 0; }
int gethostname(char *name, size_t len) { if (len > 0) { strncpy(name, "browser", len); name[len-1] = 0; } return 0; }
int posix_madvise(void *a, size_t l, int adv) { (void)a; (void)l; (void)adv; return 0; }
