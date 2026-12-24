#pragma once

int alignFour(int n);
int wholeBlocks(int n, int width);
int drift(int ticks);
bool selected(int key);
int triangular(int n);
int checkDigit(int n);

struct Wallet {
    int balance;
    bool take(int amount);
    void refund(int amount);
};

struct Counter {
    int left;
    bool hit(int n);
    void restore(int n);
};

struct Gauge {
    int value;
    void heat(int step);
    bool cool(int amount);
};

int gatePass(int units, int quota);
int stepRefund(int paid, int fee);
int routeTag(int tag, int limit);

int dropEven(int n, int base);
int skipThird(int n, int credit);
int maskSlot(int count, int blocked);

int zoneAdjust(int mode, int value);
int adjustDelay(int kind, int delay);
int switchRoute(int kind, int value);

int bundleLength(int n, int capacity);
int crateCount(int items, int width);
int warmStart(int ticks, int threshold);

int smallPurchase(int credit, int request);
int advanceCounter(int limit, int step);
int gaugeStart(int level, int extra);

int rowWeight(int rows, int cut);
int tileScore(int rows, int edge);
int fallSteps(int count, int stride);

int drain(int n, int rate);
int growTo(int value, int target);
int readDigits(int n, int limit);

int greenBatch(int n, int bias);
int sumLoad(int n, int ceiling);
int countMark(int n, int seed);

int topUp(int credit, int rounds);
int recycle(int limit, int rolls);
int fanCycle(int level, int ticks);

int finalGap(int n, int step);
int reverseRun(int base, int count);
int nextLevel(int a, int b);
