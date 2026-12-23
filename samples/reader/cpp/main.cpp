#include "handle.hpp"

int main()
{
    PacketHandler handler;
    const Packet valid{0x85};
    const Packet invalid{0xff};

    if (!ReadPacket(&valid, handler) || handler.LastValue() != 5)
    {
        return 1;
    }
    if (ReadPacket(nullptr, handler) || handler.LastValue() != 5)
    {
        return 2;
    }
    if (ReadPacket(&invalid, handler) || handler.LastValue() != 5)
    {
        return 3;
    }
    return 0;
}
