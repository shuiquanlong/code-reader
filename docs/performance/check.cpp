// Facilitator only. Keep the correction key outside the participant workspace.
#include "tasks/tasks.hpp"
#include <iostream>

int main() {
    int failures = 0;
    const auto check = [&](const char* name, int actual, int expected) {
        if (actual != expected) {
            std::cerr << name << " expected " << expected << ", got " << actual << '\n';
            ++failures;
        }
    };
    check("gatePass", gatePass(6, 6), 0);
    check("stepRefund", stepRefund(4, 6), -6);
    check("routeTag", routeTag(7, 7), 8);
    check("dropEven", dropEven(5, 2), 11);
    check("skipThird", skipThird(5, 20), 8);
    check("maskSlot", maskSlot(4, 2), 13);
    check("zoneAdjust", zoneAdjust(0, 5), 12);
    check("adjustDelay", adjustDelay(2, 9), 4);
    check("switchRoute", switchRoute(1, 3), 12);
    check("bundleLength", bundleLength(5, 7), -8);
    check("crateCount", crateCount(13, 4), 4);
    check("warmStart", warmStart(10, 7), 0);
    check("smallPurchase", smallPurchase(8, 5), 4);
    check("advanceCounter", advanceCounter(7, 6), -5);
    check("gaugeStart", gaugeStart(5, 2), 6);
    check("rowWeight", rowWeight(3, 2), 12);
    check("tileScore", tileScore(3, 5), 14);
    check("fallSteps", fallSteps(3, 4), 10);
    check("drain", drain(5, 2), -3);
    check("growTo", growTo(7, 7), 10);
    check("readDigits", readDigits(154, 8), 18);
    check("greenBatch", greenBatch(6, 1), 9);
    check("sumLoad", sumLoad(5, 7), 10);
    check("countMark", countMark(5, 2), 10);
    check("topUp", topUp(5, 5), 2);
    check("recycle", recycle(5, 5), 5);
    check("fanCycle", fanCycle(2, 6), 2);
    check("finalGap", finalGap(11, 3), 2);
    check("reverseRun", reverseRun(5, 3), 0);
    check("nextLevel", nextLevel(3, 9), -3);
    if (failures == 0) std::cout << "30/30 correct\n";
    return failures == 0 ? 0 : 1;
}
