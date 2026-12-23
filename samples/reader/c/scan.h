#pragma once

#include <stddef.h>
#include <stdint.h>

/**
 * @brief 统计首个结束标记前的普通帧和重传帧。
 * @param frames 帧类型序列，可为空指针。
 * @param count 可读取的元素个数，允许为零。
 * @return 接收的帧数。空指针返回零。
 */
size_t CountAccepted(const uint8_t* frames, size_t count);
