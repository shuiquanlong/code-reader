#include "tasks.hpp"

int gatePass(int units, int quota) {
    if (units < 0) return -3;
    if (units >= quota) return units - quota;
    return units + quota;
}

int dropEven(int n, int base) {
    int total = base;
    for (int i = 1; i <= n; ++i) {
        if (i % 2 == 0) continue;
        total += i;
    }
    return total;
}

int zoneAdjust(int mode, int value) {
    switch (mode) {
    case 0: ++value; [[fallthrough]];
    case 1: value *= 2; break;
    default: value = -1;
    }
    return value;
}

int bundleLength(int n, int capacity) {
    if (n <= 0) return 0;
    const int need = alignFour(n);
    if (need > capacity) return -need;
    return capacity - need;
}

int smallPurchase(int credit, int request) {
    Wallet wallet{credit};
    if (!wallet.take(request)) return -wallet.balance;
    wallet.refund(1);
    return wallet.balance;
}

int rowWeight(int rows, int cut) {
    int total = 0;
    for (int i = 0; i < rows; ++i) {
        for (int j = 0; j < 4; ++j) {
            if (j == cut) break;
            total += i + 1;
        }
    }
    return total;
}

int drain(int n, int rate) {
    int ticks = 0;
    do {
        n -= rate;
        ++ticks;
        if (n < 0) return -ticks;
    } while (n > 0);
    return ticks;
}

int greenBatch(int n, int bias) {
    int total = 0;
    for (int i = 1; i <= n; ++i) {
        const int key = i + bias;
        if (!selected(key)) continue;
        total += i;
    }
    return total;
}

int topUp(int credit, int rounds) {
    Wallet wallet{credit};
    for (int i = 1; i <= rounds; ++i) {
        if (!wallet.take(i)) break;
        wallet.refund(1);
    }
    return wallet.balance;
}

int finalGap(int n, int step) {
    int current = n;
    int rounds = 0;
    while (current > step) {
        current -= step;
        ++rounds;
        if (rounds >= 3) return current;
    }
    return current + rounds;
}
