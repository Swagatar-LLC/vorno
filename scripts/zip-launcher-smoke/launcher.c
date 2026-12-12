/* Separate native process: no pre-exec callbacks in the host. Smoke only. */
#include <stdio.h>
#include <sys/resource.h>
#include <unistd.h>

int main(int argc, char **argv) {
    if (argc != 8 || argv[1][0] != '/' || argv[2][0] != '/') return 64;
    const struct rlimit limit = {65536, 65536};
    if (setrlimit(RLIMIT_FSIZE, &limit) != 0) {
        perror("RLIMIT_FSIZE");
        return 125;
    }
    char *const command[] = {"/usr/bin/sandbox-exec", "-f", argv[1], argv[2], argv[3],
                             argv[4], argv[5], argv[6], argv[7], NULL};
    execv(command[0], command);
    perror("sandbox-exec");
    return 125;
}
