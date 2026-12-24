#include "tasks.hpp"

int routeTag(int tag, int limit) {
    if (tag % 2 != 0) return tag + 1;
    if (tag == limit) return 42;
    return 0;
}

int maskSlot(int count, int blocked) {
    int total = 1;
    for (int i = 0; i < count; ++i) {
        if (i == blocked) continue;
        total = total * 2 + i;
    }
    return total;
}

int switchRoute(int kind, int value) {
    switch (kind) {
    case 4: value -= 2; [[fallthrough]];
    case 5: value += 10; break;
    default: value *= 4;
    }
    return value;
}

int warmStart(int ticks, int threshold) {
    if (ticks < 0) return -1;
    const int margin = drift(ticks);
    if (margin >= threshold) return margin - threshold;
    return threshold;
}

int gaugeStart(int level, int extra) {
    Gauge gauge{level};
    gauge.heat(extra);
    if (!gauge.cool(3)) return 0;
    return gauge.value;
}

int fallSteps(int count, int stride) {
    int score = 0;
    for (int row = count; row > 0; --row) {
        for (int i = stride; i > 0; --i) {
            if (i < row) break;
            score += i - row;
        }
    }
    return score;
}

int readDigits(int n, int limit) {
    int sum = 0;
    do {
        sum += n % 10;
        n /= 10;
        if (sum >= limit) return sum * 2;
    } while (n > 0);
    return sum;
}

int countMark(int n, int seed) {
    int total = 0;
    for (int i = 0; i < n; ++i) {
        const int mark = checkDigit(i + seed);
        if (mark == 0) continue;
        total += mark;
    }
    return total;
}

int fanCycle(int level, int ticks) {
    Gauge gauge{level};
    for (int i = 1; i <= ticks; ++i) {
        gauge.heat(1);
        if (!gauge.cool(i)) break;
    }
    return gauge.value;
}

int nextLevel(int a, int b) {
    int value = a;
    int index = 0;
    while (value < b) {
        ++index;
        value += index;
        if (value == b) return -index;
    }
    return value + index;
}
