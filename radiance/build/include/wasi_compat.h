/* declarations of POSIX calls that wasm32-wasi lacks; stubs live in wasi_compat.c */
#ifndef _WASI_COMPAT_H
#define _WASI_COMPAT_H
#ifdef __wasi__
#include <stdio.h>
#include <sys/types.h>
#include <unistd.h>
#ifdef __cplusplus
extern "C" {
#endif
int mkstemp(char *tmpl);
char *mktemp(char *tmpl);
uid_t getuid(void);
uid_t geteuid(void);
FILE *popen(const char *cmd, const char *mode);
int pclose(FILE *fp);
void tzset(void);
int dup(int fd);
int dup2(int oldfd, int newfd);
int pipe(int fds[2]);
pid_t fork(void);
pid_t vfork(void);
int execv(const char *path, char *const argv[]);
int execvp(const char *file, char *const argv[]);
int execl(const char *path, const char *arg, ...);
int execlp(const char *file, const char *arg, ...);
int kill(pid_t pid, int sig);
unsigned alarm(unsigned seconds);
int system(const char *cmd);
int nice(int inc);
int setpgid(pid_t pid, pid_t pgid);
pid_t getppid(void);
#ifdef __cplusplus
}
#endif
#endif
#endif
