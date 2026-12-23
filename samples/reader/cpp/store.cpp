#include "handle.hpp"

std::uint8_t PacketHandler::decode(const Packet& p)
{
    return p.Payload();
}

void PacketHandler::save(std::uint8_t msg)
{
    m_last_value = msg;
}
