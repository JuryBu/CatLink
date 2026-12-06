package com.limelight;

import io.github.jurybu.catlink.CatLinkDiagLogger;

/**
 * Bridges Moonlight nvstream protocol logs directly into CatLink's redacted diagnostic ring buffer.
 */
public final class LimeLog {
    private LimeLog() {}

    public static void info(String msg) {
        if (msg != null && !msg.isEmpty()) {
            CatLinkDiagLogger.INSTANCE.log("INFO", "Moonlight", msg);
        }
    }

    public static void warning(String msg) {
        if (msg != null && !msg.isEmpty()) {
            CatLinkDiagLogger.INSTANCE.log("WARN", "Moonlight", msg);
        }
    }

    public static void severe(String msg) {
        if (msg != null && !msg.isEmpty()) {
            CatLinkDiagLogger.INSTANCE.log("ERROR", "Moonlight", msg);
        }
    }
}
