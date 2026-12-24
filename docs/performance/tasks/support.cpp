#include "tasks.hpp"

int alignFour(int n) { return ((n + 3) / 4) * 4; }
int wholeBlocks(int n, int width) { return n / width; }
int drift(int ticks) { return ticks - ticks / 3; }
bool selected(int key) { return key % 3 == 1; }
int triangular(int n) { return n * (n + 1) / 2; }
int checkDigit(int n) { return (n * 2) % 5; }

bool Wallet::take(int amount) {
    if (amount > balance) return false;
    balance -= amount;
    return true;
}

void Wallet::refund(int amount) { balance += amount; }

bool Counter::hit(int n) {
    if (left < n) return false;
    left -= n;
    return true;
}

void Counter::restore(int n) { left += n; }

void Gauge::heat(int step) { value += step * 2; }

bool Gauge::cool(int amount) {
    if (amount > value) return false;
    value -= amount;
    return true;
}
