#include "scan.h"

int main(void)
{
    const uint8_t frames[] = {1, 0, 2, 9, 1, 255, 2};
    const size_t count = sizeof(frames) / sizeof(frames[0]);

    if (CountAccepted(NULL, count) != 0 || CountAccepted(frames, 0) != 0)
    {
        return 1;
    }
    if (CountAccepted(frames, 3) != 2 || CountAccepted(frames, count) != 3)
    {
        return 2;
    }
    return 0;
}
