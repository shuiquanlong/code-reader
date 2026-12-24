#include "tasks.hpp"

int stepRefund(int paid, int fee) {
    if (paid == 0) return 8;
    if (paid < fee) return -fee;
    return paid - fee;
}

int skipThird(int n, int credit) {
    int left = credit;
    for (int i = n; i > 0; --i) {
        if (i % 3 == 0) continue;
        left -= i;
    }
    return left;
}

int adjustDelay(int kind, int delay) {
    switch (kind) {
    case 3: delay *= 3; [[fallthrough]];
    case 2: delay -= 5; break;
    default: ++delay;
    }
    return delay;
}

int crateCount(int items, int width) {
    if (width < 1) return -1;
    const int full = wholeBlocks(items, width);
    if (items == full * width) return full;
    return full + 1;
}

int advanceCounter(int limit, int step) {
    Counter counter{limit};
    counter.hit(2);
    if (counter.hit(step)) return counter.left;
    return -counter.left;
}

int tileScore(int rows, int edge) {
    int score = 0;
    for (int i = 1; i <= rows; ++i) {
        for (int j = i; j <= edge; ++j) {
            if (j % 4 == 0) break;
            score += j;
        }
    }
    return score;
}

int growTo(int value, int target) {
    int step = 0;
    do {
        value += 3;
        ++step;
        if (step == 4) return 0;
    } while (value < target);
    return value;
}

int sumLoad(int n, int ceiling) {
    int total = 0;
    for (int i = 1; i <= n; ++i) {
        const int cost = triangular(i);
        if (cost > ceiling) break;
        total += cost;
    }
    return total;
}

int recycle(int limit, int rolls) {
    Counter counter{limit};
    for (int i = 0; i < rolls; ++i) {
        if (!counter.hit(2)) continue;
        counter.restore(i);
    }
    return counter.left;
}

int reverseRun(int base, int count) {
    int value = base;
    int step = count;
    while (step > 0) {
        const int old = step--;
        if (old == value) return -step;
        value -= 2;
    }
    return value;
}
