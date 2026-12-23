#pragma once

#include <cstdint>

/**
 * @ingroup ReaderSamples
 * @brief 单字节报文。
 * @details 最高位是标志位。全一字节保留为无效值。
 */
class Packet
{
public:
    /**
     * @brief 保留报文原始值。
     * @param raw 任意单字节数据。
     */
    explicit Packet(std::uint8_t raw) : m_raw(raw) {}

    /**
     * @brief 检查保留值。
     * @return 有效报文返回 true。
     */
    bool valid() const
    {
        return m_raw != 0xff;
    }

    /**
     * @brief 读取去除标志位后的有效数据。
     * @return 低七位，范围为 0 到 127。
     */
    std::uint8_t Payload() const
    {
        return m_raw & 0x7f;
    }

private:
    std::uint8_t m_raw;
};

/**
 * @ingroup ReaderSamples
 * @brief 解码报文并保存最近一个有效值。
 * @details 初始值为零，收到无效报文时保留旧值。
 */
class PacketHandler
{
public:
    /**
     * @brief 处理单条报文。
     * @param p 待检查的报文。
     * @return 有效报文返回 true，无效报文返回 false。
     */
    bool handle(const Packet& p);

    /**
     * @brief 读取当前保存的值。
     * @return 最近一次保存的低七位，默认为零。
     */
    std::uint8_t LastValue() const
    {
        return m_last_value;
    }

private:
    static std::uint8_t decode(const Packet& p);
    void save(std::uint8_t msg);

    std::uint8_t m_last_value = 0;
};

/**
 * @brief 检查输入指针后交给处理器。
 * @param packet 借用的报文，可为空指针。
 * @param handler 接收有效报文的处理器。
 * @return 空指针或无效报文返回 false，处理器状态不变。成功返回 true。
 */
bool ReadPacket(const Packet* packet, PacketHandler& handler);
