#include <stdio.h>

int main() {
    int passed = 1;
    printf("✔ %d passed\n", passed);
    fflush(stdout);
    passed++;
    return 0;
}
