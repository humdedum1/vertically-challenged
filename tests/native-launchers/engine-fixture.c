#include <stdio.h>

int main(int argc, char **argv) {
#if defined(_M_ARM64) || defined(__aarch64__)
    const char *arch = "ARM64";
#else
    const char *arch = "X64";
#endif
    printf("%s:%s\n", arch, argc > 1 ? argv[1] : "");
    return 0;
}
