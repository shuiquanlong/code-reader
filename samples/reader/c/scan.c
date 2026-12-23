#include "scan.h"

enum FrameKind
{
    Idle = 0,
    Data = 1,
    Retry = 2,
    End = 255
};

size_t CountAccepted(const uint8_t* frames, size_t count)
{
    if (frames == NULL)
    {
        return 0;
    }

    size_t accepted = 0;
    for (size_t i = 0; i < count; ++i)
    {
        if (frames[i] == End)
        {
            break;
        }
        switch (frames[i])
        {
        case Idle:
            continue;
        case Data:
        case Retry:
            ++accepted;
            break;
        }
    }
    return accepted;
}
