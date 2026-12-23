#include "handle.hpp"

bool ReadPacket(const Packet* packet, PacketHandler& handler)
{
    if (packet == nullptr)
    {
        return false;
    }
    return handler.handle(*packet);
}

// 保持设计稿第 2 节的八行布局，方便按相对行号检查回跳。
// clang-format off
bool PacketHandler::handle(const Packet& p) {
    if (!p.valid()) {
        return false;
    }
    auto msg = decode(p);
    save(msg);
    return true;
}
// clang-format on
