import mongoose from "mongoose";
import { OrderModel } from "../model/OrderModel.js";
import { holdingsModels } from "../model/HoldingsModel.js";

export const createOrder = async (req, res) => {
    let session = null;
    let isTransactionActive = false;

    try {
        // User ownership: derive user ID strictly from authenticated token
        const userId = req.user?.userId || req.user?._id;
        if (!userId) {
            return res.status(401).json({
                message: "Authentication required",
                error: "AUTHENTICATION_ERROR"
            });
        }

        const { name, qty, price, mode, orderType } = req.body || {};

        // 1. Validation: Name (non-empty string)
        if (!name || typeof name !== "string" || name.trim().length === 0) {
            return res.status(400).json({
                message: "Stock name must be a non-empty string",
                error: "VALIDATION_ERROR"
            });
        }

        const parseStrictNumber = (val) => {
            if (typeof val === "number") return val;
            if (typeof val === "string" && val.trim().length > 0) return Number(val);
            return NaN;
        };

        // 2. Validation: Quantity (positive integer)
        const parsedQty = parseStrictNumber(qty);
        if (!Number.isInteger(parsedQty) || parsedQty <= 0) {
            return res.status(400).json({
                message: "Quantity must be a positive integer",
                error: "VALIDATION_ERROR"
            });
        }

        // 3. Validation: Price (finite number >= 0.01)
        const parsedPrice = parseStrictNumber(price);
        if (!Number.isFinite(parsedPrice) || parsedPrice < 0.01) {
            return res.status(400).json({
                message: "Price must be a finite number of at least 0.01",
                error: "VALIDATION_ERROR"
            });
        }

        // 4. Validation: Mode (BUY or SELL)
        if (!mode || typeof mode !== "string") {
            return res.status(400).json({
                message: "Order mode is required",
                error: "VALIDATION_ERROR"
            });
        }
        const normalizedMode = mode.trim().toUpperCase();
        if (!["BUY", "SELL"].includes(normalizedMode)) {
            return res.status(400).json({
                message: "Order mode must be either BUY or SELL",
                error: "VALIDATION_ERROR"
            });
        }

        // 5. Validation: Order Type & LIMIT order rejection
        let normalizedOrderType = "MARKET";
        if (orderType !== undefined) {
            if (typeof orderType !== "string" || orderType.trim().length === 0) {
                return res.status(400).json({
                    message: "Invalid orderType. Supported types: MARKET, LIMIT",
                    error: "VALIDATION_ERROR"
                });
            }
            normalizedOrderType = orderType.trim().toUpperCase();
        }
        if (!["MARKET", "LIMIT"].includes(normalizedOrderType)) {
            return res.status(400).json({
                message: "Invalid orderType. Supported types: MARKET, LIMIT",
                error: "VALIDATION_ERROR"
            });
        }

        if (normalizedOrderType === "LIMIT") {
            return res.status(400).json({
                message: "LIMIT orders are currently not supported. Only MARKET orders can be executed.",
                error: "UNSUPPORTED_ORDER_TYPE"
            });
        }

        const cleanName = name.trim().toUpperCase();

        const isTransactionUnsupportedError = (err) =>
            err?.code === 20 ||
            err?.codeName === "IllegalOperation" ||
            /transaction numbers are only allowed on a replica set|transactions are not supported/i.test(
                err?.message || ""
            );

        const runOrderExecution = async (activeSession) => {
            const sessionOptions = activeSession ? { session: activeSession } : {};

            // User-scoped holdings query
            const holdingQuery = { name: cleanName, userId };

        if (normalizedMode === "BUY") {
            let existingHolding = await holdingsModels.findOne(holdingQuery, null, sessionOptions);
            let originalHoldingSnapshot = null;
            let isNewHolding = false;

            if (existingHolding) {
                originalHoldingSnapshot = {
                    qty: existingHolding.qty,
                    avg: existingHolding.avg,
                    price: existingHolding.price,
                    net: existingHolding.net,
                    day: existingHolding.day
                };

                const currentQty = existingHolding.qty;
                const currentAvg = existingHolding.avg;
                const newTotalQty = currentQty + parsedQty;
                const newAvgPrice = ((currentQty * currentAvg) + (parsedQty * parsedPrice)) / newTotalQty;
                const netPercent = (((parsedPrice - newAvgPrice) / newAvgPrice) * 100).toFixed(2);

                existingHolding.qty = newTotalQty;
                existingHolding.avg = Number(newAvgPrice.toFixed(2));
                existingHolding.price = parsedPrice;
                existingHolding.net = Number(netPercent) >= 0 ? `+${netPercent}%` : `${netPercent}%`;
                await existingHolding.save(sessionOptions);
            } else {
                isNewHolding = true;
                existingHolding = new holdingsModels({
                    name: cleanName,
                    qty: parsedQty,
                    avg: parsedPrice,
                    price: parsedPrice,
                    net: "+0.00%",
                    day: "+0.00%",
                    userId
                });
                await existingHolding.save(sessionOptions);
            }

            const newOrder = new OrderModel({
                name: cleanName,
                qty: parsedQty,
                price: parsedPrice,
                mode: "BUY",
                orderType: normalizedOrderType,
                status: "COMPLETED",
                userId
            });

            try {
                await newOrder.save(sessionOptions);
                if (isTransactionActive) {
                    await commitWithRetry(session);
                }
            } catch (orderSaveErr) {
                if (isTransactionActive) {
                    await session.abortTransaction();
                } else {
                    // Manual rollback for database consistency on standalone Mongo
                    if (isNewHolding && existingHolding?._id) {
                        await holdingsModels.deleteOne({ _id: existingHolding._id });
                    } else if (originalHoldingSnapshot && existingHolding) {
                        Object.assign(existingHolding, originalHoldingSnapshot);
                        await existingHolding.save();
                    }
                }
                throw orderSaveErr;
            }

            return res.status(201).json({
                message: "Buy order executed successfully and portfolio updated",
                order: newOrder
            });
        } else if (normalizedMode === "SELL") {
            const existingHolding = await holdingsModels.findOne(holdingQuery, null, sessionOptions);

            if (!existingHolding || existingHolding.qty < parsedQty) {
                const availableQty = existingHolding ? existingHolding.qty : 0;
                const rejectedOrder = new OrderModel({
                    name: cleanName,
                    qty: parsedQty,
                    price: parsedPrice,
                    mode: "SELL",
                    orderType: normalizedOrderType,
                    status: "REJECTED",
                    reason: `Insufficient holdings. Available: ${availableQty}, Requested: ${parsedQty}`,
                    userId
                });
                await rejectedOrder.save(sessionOptions);

                if (isTransactionActive) {
                    await commitWithRetry(session);
                }

                return res.status(400).json({
                    message: `Sell order rejected: Insufficient holdings (Available: ${availableQty}, Requested: ${parsedQty})`,
                    order: rejectedOrder,
                    error: "INSUFFICIENT_HOLDINGS"
                });
            }

            const originalHoldingSnapshot = {
                qty: existingHolding.qty,
                avg: existingHolding.avg,
                price: existingHolding.price,
                net: existingHolding.net,
                day: existingHolding.day
            };
            const isFullLiquidation = existingHolding.qty === parsedQty;

            if (isFullLiquidation) {
                await holdingsModels.deleteOne({ _id: existingHolding._id }, sessionOptions);
            } else {
                existingHolding.qty -= parsedQty;
                existingHolding.price = parsedPrice;
                const netPercent = (((parsedPrice - existingHolding.avg) / existingHolding.avg) * 100).toFixed(2);
                existingHolding.net = Number(netPercent) >= 0 ? `+${netPercent}%` : `${netPercent}%`;
                await existingHolding.save(sessionOptions);
            }

            const newOrder = new OrderModel({
                name: cleanName,
                qty: parsedQty,
                price: parsedPrice,
                mode: "SELL",
                orderType: normalizedOrderType,
                status: "COMPLETED",
                userId
            });

            try {
                await newOrder.save(sessionOptions);
                if (isTransactionActive) {
                    await commitWithRetry(session);
                }
            } catch (orderSaveErr) {
                if (isTransactionActive) {
                    await session.abortTransaction();
                } else {
                    // Manual rollback for database consistency on standalone Mongo
                    if (isFullLiquidation) {
                        const restoredHolding = new holdingsModels({
                            _id: existingHolding._id,
                            name: cleanName,
                            ...originalHoldingSnapshot,
                            userId
                        });
                        await restoredHolding.save();
                    } else {
                        Object.assign(existingHolding, originalHoldingSnapshot);
                        await existingHolding.save();
                    }
                }
                throw orderSaveErr;
            }

            return res.status(201).json({
                message: "Sell order executed successfully and holdings deducted",
                order: newOrder
            });
        }
        };

        const commitWithRetry = async (activeSession) => {
            const MAX_COMMIT_RETRIES = 3;
            for (let commitAttempt = 1; commitAttempt <= MAX_COMMIT_RETRIES; commitAttempt++) {
                try {
                    await activeSession.commitTransaction();
                    return;
                } catch (commitErr) {
                    if (
                        commitErr?.hasErrorLabel?.("UnknownTransactionCommitResult") &&
                        commitAttempt < MAX_COMMIT_RETRIES
                    ) {
                        continue;
                    }
                    throw commitErr;
                }
            }
        };

        const isRetryableTransactionError = (err) =>
            err?.hasErrorLabel?.("TransientTransactionError") ||
            err?.code === 112 ||
            err?.code === 11000;

        if (mongoose.connection?.readyState === 1) {
            const MAX_TX_RETRIES = 3;
            for (let attempt = 1; attempt <= MAX_TX_RETRIES; attempt++) {
                try {
                    session = await mongoose.startSession();
                    session.startTransaction();
                    isTransactionActive = true;
                    return await runOrderExecution(session);
                } catch (txErr) {
                    if (isTransactionActive && session) {
                        try {
                            await session.abortTransaction();
                        } catch {
                            // Ignore abort errors on standalone servers
                        }
                        await session.endSession();
                        session = null;
                        isTransactionActive = false;
                    }
                    if (isTransactionUnsupportedError(txErr)) {
                        try {
                            return await runOrderExecution(null);
                        } catch (fallbackErr) {
                            if (fallbackErr?.code === 11000) {
                                return await runOrderExecution(null);
                            }
                            throw fallbackErr;
                        }
                    }
                    if (isRetryableTransactionError(txErr) && attempt < MAX_TX_RETRIES) {
                        continue;
                    }
                    throw txErr;
                }
            }
        }

        return await runOrderExecution(null);
    } catch (err) {
        if (isTransactionActive && session) {
            try {
                await session.abortTransaction();
            } catch {
                // Ignore abort errors
            }
        }
        console.error("Error executing order:", err);
        return res.status(500).json({
            message: "Internal server error while executing order",
            error: "INTERNAL_SERVER_ERROR"
        });
    } finally {
        if (session) {
            try {
                await session.endSession();
            } catch {
                // Ignore session close errors
            }
        }
    }
};

export const getAllOrders = async (req, res) => {
    try {
        const userId = req.user?.userId || req.user?._id;
        if (!userId) {
            return res.status(401).json({
                message: "Authentication required",
                error: "AUTHENTICATION_ERROR"
            });
        }

        const allOrders = await OrderModel.find({ userId }).sort({ createdAt: -1 });
        return res.status(200).json(allOrders);
    } catch (err) {
        console.error("Error fetching orders:", err);
        return res.status(500).json({
            message: "Failed to fetch orders",
            error: "INTERNAL_SERVER_ERROR"
        });
    }
};
