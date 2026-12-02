import test from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { createOrder, getAllOrders } from "../controllers/orderController.js";
import { OrderModel } from "../model/OrderModel.js";
import { holdingsModels } from "../model/HoldingsModel.js";

const TEST_USER_ID = "507f191e810c19729de860ea";
const OTHER_USER_ID = "507f191e810c19729de860eb";

// Helper mock response factory
const createMockRes = () => {
    return {
        statusCode: 200,
        body: null,
        status(code) {
            this.statusCode = code;
            return this;
        },
        json(data) {
            this.body = data;
            return this;
        }
    };
};

test("Authentication: rejects unauthenticated order placement (no req.user)", async () => {
    const req = {
        body: { name: "INFY", qty: 5, price: 100, mode: "BUY" }
    };
    const res = createMockRes();
    await createOrder(req, res);
    assert.equal(res.statusCode, 401);
    assert.equal(res.body.error, "AUTHENTICATION_ERROR");
});

test("Authentication: rejects unauthenticated requests even if req.body.userId is provided", async () => {
    const req = {
        body: { name: "INFY", qty: 5, price: 100, mode: "BUY", userId: TEST_USER_ID }
    };
    const res = createMockRes();
    await createOrder(req, res);
    assert.equal(res.statusCode, 401);
    assert.equal(res.body.error, "AUTHENTICATION_ERROR");
});

test("Authentication: rejects unauthenticated order retrieval (no req.user)", async () => {
    const req = {};
    const res = createMockRes();
    await getAllOrders(req, res);
    assert.equal(res.statusCode, 401);
    assert.equal(res.body.error, "AUTHENTICATION_ERROR");
});

test("Validation: rejects empty or non-string stock names", async () => {
    const invalidNames = ["", "   ", null, undefined, 123, {}];
    for (const name of invalidNames) {
        const req = {
            user: { userId: TEST_USER_ID },
            body: { name, qty: 5, price: 100, mode: "BUY" }
        };
        const res = createMockRes();
        await createOrder(req, res);
        assert.equal(res.statusCode, 400);
        assert.equal(res.body.error, "VALIDATION_ERROR");
    }
});

test("Validation: rejects non-integer or non-positive quantities", async () => {
    const invalidQtys = [0, -1, -50, 1.5, "five", null, undefined, NaN];
    for (const qty of invalidQtys) {
        const req = {
            user: { userId: TEST_USER_ID },
            body: { name: "INFY", qty, price: 100, mode: "BUY" }
        };
        const res = createMockRes();
        await createOrder(req, res);
        assert.equal(res.statusCode, 400);
        assert.equal(res.body.error, "VALIDATION_ERROR");
    }
});

test("Validation: rejects non-finite, zero, or negative prices", async () => {
    const invalidPrices = [0, -100, Infinity, -Infinity, "one hundred", null, NaN];
    for (const price of invalidPrices) {
        const req = {
            user: { userId: TEST_USER_ID },
            body: { name: "INFY", qty: 10, price, mode: "BUY" }
        };
        const res = createMockRes();
        await createOrder(req, res);
        assert.equal(res.statusCode, 400);
        assert.equal(res.body.error, "VALIDATION_ERROR");
    }
});

test("Validation: rejects invalid mode", async () => {
    const invalidModes = ["HOLD", "INVALID", "", null, 123];
    for (const mode of invalidModes) {
        const req = {
            user: { userId: TEST_USER_ID },
            body: { name: "INFY", qty: 10, price: 100, mode }
        };
        const res = createMockRes();
        await createOrder(req, res);
        assert.equal(res.statusCode, 400);
        assert.equal(res.body.error, "VALIDATION_ERROR");
    }
});

test("Validation: rejects unsupported LIMIT orders with HTTP 400", async () => {
    const req = {
        user: { userId: TEST_USER_ID },
        body: { name: "INFY", qty: 10, price: 100, mode: "BUY", orderType: "LIMIT" }
    };
    const res = createMockRes();
    await createOrder(req, res);
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.error, "UNSUPPORTED_ORDER_TYPE");
    assert.match(res.body.message, /LIMIT orders are currently not supported/i);
});

test("Validation: rejects unknown order types", async () => {
    const req = {
        user: { userId: TEST_USER_ID },
        body: { name: "INFY", qty: 10, price: 100, mode: "BUY", orderType: "STOP_LOSS" }
    };
    const res = createMockRes();
    await createOrder(req, res);
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.error, "VALIDATION_ERROR");
});

test("Execution: BUY creates new holding with authenticated userId", async () => {
    const origFindOne = holdingsModels.findOne;
    const origHoldingSave = holdingsModels.prototype.save;
    const origOrderSave = OrderModel.prototype.save;

    try {
        let savedHolding = null;
        let savedOrder = null;

        holdingsModels.findOne = async () => null;
        holdingsModels.prototype.save = async function () {
            savedHolding = this;
            return this;
        };
        OrderModel.prototype.save = async function () {
            savedOrder = this;
            return this;
        };

        const req = {
            user: { userId: TEST_USER_ID },
            body: { name: "tcs", qty: 10, price: 3200, mode: "buy" }
        };
        const res = createMockRes();
        await createOrder(req, res);

        assert.equal(res.statusCode, 201);
        assert.equal(savedHolding.name, "TCS");
        assert.equal(savedHolding.qty, 10);
        assert.equal(savedHolding.avg, 3200);
        assert.equal(savedHolding.price, 3200);
        assert.equal(savedHolding.net, "+0.00%");
        assert.equal(String(savedHolding.userId), TEST_USER_ID);
        assert.equal(savedOrder.status, "COMPLETED");
        assert.equal(savedOrder.mode, "BUY");
        assert.equal(String(savedOrder.userId), TEST_USER_ID);
    } finally {
        holdingsModels.findOne = origFindOne;
        holdingsModels.prototype.save = origHoldingSave;
        OrderModel.prototype.save = origOrderSave;
    }
});

test("Execution: BUY computes accurate weighted-average price on existing holdings", async () => {
    const origFindOne = holdingsModels.findOne;
    const origHoldingSave = holdingsModels.prototype.save;
    const origOrderSave = OrderModel.prototype.save;

    try {
        // Initial holding: 10 shares @ 100 avg
        const existingDoc = {
            name: "RELIANCE",
            userId: TEST_USER_ID,
            qty: 10,
            avg: 100,
            price: 100,
            net: "+0.00%",
            day: "+0.00%",
            save: async function () { return this; }
        };

        holdingsModels.findOne = async () => existingDoc;
        OrderModel.prototype.save = async function () { return this; };

        // Buy 10 more shares @ 200
        // New qty = 20
        // New avg = ((10*100) + (10*200)) / 20 = 150.00
        const req = {
            user: { userId: TEST_USER_ID },
            body: { name: "RELIANCE", qty: 10, price: 200, mode: "BUY" }
        };
        const res = createMockRes();
        await createOrder(req, res);

        assert.equal(res.statusCode, 201);
        assert.equal(existingDoc.qty, 20);
        assert.equal(existingDoc.avg, 150);
        assert.equal(existingDoc.price, 200);
        assert.equal(existingDoc.net, "+33.33%");
    } finally {
        holdingsModels.findOne = origFindOne;
        holdingsModels.prototype.save = origHoldingSave;
        OrderModel.prototype.save = origOrderSave;
    }
});

test("Execution: SELL successfully decrements holding on partial sale", async () => {
    const origFindOne = holdingsModels.findOne;
    const origOrderSave = OrderModel.prototype.save;

    try {
        const existingDoc = {
            name: "INFY",
            userId: TEST_USER_ID,
            qty: 15,
            avg: 1500,
            price: 1500,
            net: "+0.00%",
            day: "+0.00%",
            save: async function () { return this; }
        };

        holdingsModels.findOne = async () => existingDoc;
        let savedOrder = null;
        OrderModel.prototype.save = async function () {
            savedOrder = this;
            return this;
        };

        const req = {
            user: { userId: TEST_USER_ID },
            body: { name: "INFY", qty: 5, price: 1600, mode: "SELL" }
        };
        const res = createMockRes();
        await createOrder(req, res);

        assert.equal(res.statusCode, 201);
        assert.equal(existingDoc.qty, 10);
        assert.equal(existingDoc.price, 1600);
        assert.equal(savedOrder.status, "COMPLETED");
        assert.equal(savedOrder.mode, "SELL");
        assert.equal(String(savedOrder.userId), TEST_USER_ID);
    } finally {
        holdingsModels.findOne = origFindOne;
        OrderModel.prototype.save = origOrderSave;
    }
});

test("Execution: SELL deletes holding on full liquidation", async () => {
    const origFindOne = holdingsModels.findOne;
    const origDeleteOne = holdingsModels.deleteOne;
    const origOrderSave = OrderModel.prototype.save;

    try {
        let deleted = false;
        const existingDoc = {
            _id: "holding_123",
            name: "HDFC",
            userId: TEST_USER_ID,
            qty: 10,
            avg: 1600,
            price: 1600
        };

        holdingsModels.findOne = async () => existingDoc;
        holdingsModels.deleteOne = async ({ _id }) => {
            if (_id === "holding_123") deleted = true;
            return { deletedCount: 1 };
        };
        OrderModel.prototype.save = async function () { return this; };

        const req = {
            user: { userId: TEST_USER_ID },
            body: { name: "HDFC", qty: 10, price: 1700, mode: "SELL" }
        };
        const res = createMockRes();
        await createOrder(req, res);

        assert.equal(res.statusCode, 201);
        assert.equal(deleted, true);
    } finally {
        holdingsModels.findOne = origFindOne;
        holdingsModels.deleteOne = origDeleteOne;
        OrderModel.prototype.save = origOrderSave;
    }
});

test("Execution: SELL records REJECTED order when holdings are insufficient", async () => {
    const origFindOne = holdingsModels.findOne;
    const origOrderSave = OrderModel.prototype.save;

    try {
        const existingDoc = {
            name: "WIPRO",
            userId: TEST_USER_ID,
            qty: 3,
            avg: 400
        };

        holdingsModels.findOne = async () => existingDoc;
        let rejectedOrder = null;
        OrderModel.prototype.save = async function () {
            rejectedOrder = this;
            return this;
        };

        const req = {
            user: { userId: TEST_USER_ID },
            body: { name: "WIPRO", qty: 10, price: 450, mode: "SELL" }
        };
        const res = createMockRes();
        await createOrder(req, res);

        assert.equal(res.statusCode, 400);
        assert.equal(res.body.error, "INSUFFICIENT_HOLDINGS");
        assert.equal(rejectedOrder.status, "REJECTED");
        assert.match(rejectedOrder.reason, /Available: 3, Requested: 10/);
        assert.equal(String(rejectedOrder.userId), TEST_USER_ID);
    } finally {
        holdingsModels.findOne = origFindOne;
        OrderModel.prototype.save = origOrderSave;
    }
});

test("User Ownership: queries are strictly isolated between different users", async () => {
    const origFind = OrderModel.find;

    try {
        OrderModel.find = (filter) => {
            return {
                sort: () => {
                    if (filter.userId === TEST_USER_ID) {
                        return [{ _id: "1", name: "INFY", userId: TEST_USER_ID }];
                    }
                    return [];
                }
            };
        };

        const reqUserA = { user: { userId: TEST_USER_ID } };
        const resUserA = createMockRes();
        await getAllOrders(reqUserA, resUserA);

        const reqUserB = { user: { userId: OTHER_USER_ID } };
        const resUserB = createMockRes();
        await getAllOrders(reqUserB, resUserB);

        assert.equal(resUserA.statusCode, 200);
        assert.equal(resUserA.body.length, 1);
        assert.equal(resUserB.statusCode, 200);
        assert.equal(resUserB.body.length, 0);
    } finally {
        OrderModel.find = origFind;
    }
});

test("Database Rollback: reverts holding update if order save fails", async () => {
    const origFindOne = holdingsModels.findOne;
    const origOrderSave = OrderModel.prototype.save;

    try {
        let rolledBack = false;
        const existingDoc = {
            name: "BAJAJ",
            userId: TEST_USER_ID,
            qty: 10,
            avg: 2000,
            price: 2000,
            net: "+0.00%",
            day: "+0.00%",
            save: async function () {
                // If quantity was restored back to 10
                if (this.qty === 10) {
                    rolledBack = true;
                }
                return this;
            }
        };

        holdingsModels.findOne = async () => existingDoc;
        // Simulate order save failing in DB
        OrderModel.prototype.save = async function () {
            throw new Error("Disk full or network partition");
        };

        const origConsoleError = console.error;
        console.error = () => {};

        const req = {
            user: { userId: TEST_USER_ID },
            body: { name: "BAJAJ", qty: 5, price: 2200, mode: "BUY" }
        };
        const res = createMockRes();
        await createOrder(req, res);

        console.error = origConsoleError;

        assert.equal(res.statusCode, 500);
        assert.equal(res.body.error, "INTERNAL_SERVER_ERROR");
        // Verify holding quantity was rolled back to 10
        assert.equal(rolledBack, true);
        assert.equal(existingDoc.qty, 10);
    } finally {
        holdingsModels.findOne = origFindOne;
        OrderModel.prototype.save = origOrderSave;
    }
});

test("Error Handling: returns sanitized 500 error on database failure without leaking details", async () => {
    const origFindOne = holdingsModels.findOne;
    const origConsoleError = console.error;

    try {
        console.error = () => {};
        holdingsModels.findOne = async () => {
            throw new Error("Sensitive internal database connection leak string");
        };

        const req = {
            user: { userId: TEST_USER_ID },
            body: { name: "SBIN", qty: 5, price: 600, mode: "BUY" }
        };
        const res = createMockRes();
        await createOrder(req, res);

        assert.equal(res.statusCode, 500);
        assert.equal(res.body.error, "INTERNAL_SERVER_ERROR");
        assert.equal(res.body.message, "Internal server error while executing order");
        // Must NOT expose raw database error
        assert.equal(res.body.error_details, undefined);
        assert.equal(res.body.details, undefined);
    } finally {
        holdingsModels.findOne = origFindOne;
        console.error = origConsoleError;
    }
});

test("Standalone MongoDB Fallback: retries without transaction when replica set error occurs", async () => {
    const origReadyState = mongoose.connection.readyState;
    const origStartSession = mongoose.startSession;
    const origFindOne = holdingsModels.findOne;
    const origHoldingSave = holdingsModels.prototype.save;
    const origOrderSave = OrderModel.prototype.save;

    let sessionEnded = false;
    let fallbackExecuted = false;

    try {
        Object.defineProperty(mongoose.connection, "readyState", { value: 1, configurable: true });
        mongoose.startSession = async () => ({
            startTransaction: () => {},
            commitTransaction: async () => {},
            abortTransaction: async () => {},
            endSession: async () => {
                sessionEnded = true;
            }
        });

        holdingsModels.findOne = async (_query, _proj, options) => {
            if (options?.session) {
                const err = new Error("Transaction numbers are only allowed on a replica set member or mongos");
                err.code = 20;
                err.codeName = "IllegalOperation";
                throw err;
            }
            fallbackExecuted = true;
            return null;
        };
        holdingsModels.prototype.save = async function () {
            return this;
        };
        OrderModel.prototype.save = async function () {
            return this;
        };

        const req = {
            user: { userId: TEST_USER_ID },
            body: { name: "INFY", qty: 2, price: 1500, mode: "BUY" }
        };
        const res = createMockRes();
        await createOrder(req, res);

        assert.equal(res.statusCode, 201);
        assert.equal(sessionEnded, true);
        assert.equal(fallbackExecuted, true);
    } finally {
        Object.defineProperty(mongoose.connection, "readyState", { value: origReadyState, configurable: true });
        mongoose.startSession = origStartSession;
        holdingsModels.findOne = origFindOne;
        holdingsModels.prototype.save = origHoldingSave;
        OrderModel.prototype.save = origOrderSave;
    }
});

test("Validation: rejects explicit empty or non-string orderType with HTTP 400", async () => {
    for (const badOrderType of ["", "   ", null, 123]) {
        const req = {
            user: { userId: TEST_USER_ID },
            body: { name: "TCS", qty: 1, price: 3500, mode: "BUY", orderType: badOrderType }
        };
        const res = createMockRes();
        await createOrder(req, res);

        assert.equal(res.statusCode, 400);
        assert.equal(res.body.error, "VALIDATION_ERROR");
    }
});

test("Transaction Commit Retry: retries commitTransaction on UnknownTransactionCommitResult without re-executing order", async () => {
    const origReadyState = mongoose.connection.readyState;
    const origStartSession = mongoose.startSession;
    const origFindOne = holdingsModels.findOne;
    const origHoldingSave = holdingsModels.prototype.save;
    const origOrderSave = OrderModel.prototype.save;

    let orderSaveCount = 0;
    let commitAttempts = 0;

    try {
        Object.defineProperty(mongoose.connection, "readyState", { value: 1, configurable: true });
        mongoose.startSession = async () => ({
            startTransaction: () => {},
            commitTransaction: async () => {
                commitAttempts++;
                if (commitAttempts === 1) {
                    const err = new Error("Unknown commit result");
                    err.hasErrorLabel = (label) => label === "UnknownTransactionCommitResult";
                    throw err;
                }
            },
            abortTransaction: async () => {},
            endSession: async () => {}
        });

        holdingsModels.findOne = async () => null;
        holdingsModels.prototype.save = async function () {
            return this;
        };
        OrderModel.prototype.save = async function () {
            orderSaveCount++;
            return this;
        };

        const req = {
            user: { userId: TEST_USER_ID },
            body: { name: "HCLTECH", qty: 2, price: 1200, mode: "BUY" }
        };
        const res = createMockRes();
        await createOrder(req, res);

        assert.equal(res.statusCode, 201);
        assert.equal(commitAttempts, 2);
        assert.equal(orderSaveCount, 1); // Order must NOT be duplicated
    } finally {
        Object.defineProperty(mongoose.connection, "readyState", { value: origReadyState, configurable: true });
        mongoose.startSession = origStartSession;
        holdingsModels.findOne = origFindOne;
        holdingsModels.prototype.save = origHoldingSave;
        OrderModel.prototype.save = origOrderSave;
    }
});

test("Positions Route: /allPositions enforces authentication and user isolation", async () => {
    const express = (await import("express")).default;
    const cookieParser = (await import("cookie-parser")).default;
    const jwt = (await import("jsonwebtoken")).default;
    const positionsRoute = (await import("../routes/positionsRoute.js")).default;
    const { PositionModel } = await import("../model/PositionsModel.js");

    const origSecret = process.env.JWT_SECRET;
    const origFind = PositionModel.find;
    process.env.JWT_SECRET = "test_secret_key";

    let capturedQuery = null;
    PositionModel.find = async (query) => {
        capturedQuery = query;
        return [{ name: "TCS", qty: 5, userId: query.userId }];
    };

    const app = express();
    app.use(cookieParser());
    app.use("/", positionsRoute);

    const server = app.listen(0);
    const port = server.address().port;

    try {
        // 1. Unauthenticated request -> 401
        const unauthRes = await fetch(`http://127.0.0.1:${port}/allPositions`);
        assert.equal(unauthRes.status, 401);

        // 2. Authenticated request -> 200 and scoped to userId
        const token = jwt.sign({ userId: TEST_USER_ID }, process.env.JWT_SECRET);
        const authRes = await fetch(`http://127.0.0.1:${port}/allPositions`, {
            headers: { Cookie: `token=${token}` }
        });
        assert.equal(authRes.status, 200);
        const data = await authRes.json();
        assert.deepEqual(capturedQuery, { userId: TEST_USER_ID });
        assert.equal(data.length, 1);
    } finally {
        server.close();
        PositionModel.find = origFind;
        process.env.JWT_SECRET = origSecret;
    }
});

test("Validation: rejects price below 0.01 (e.g. 0.001) with HTTP 400", async () => {
    const req = {
        user: { userId: TEST_USER_ID },
        body: { name: "TCS", qty: 1, price: 0.001, mode: "BUY" }
    };
    const res = createMockRes();
    await createOrder(req, res);

    assert.equal(res.statusCode, 400);
    assert.equal(res.body.error, "VALIDATION_ERROR");
});

test("Validation: rejects non-numeric input types (boolean, empty string, array) with HTTP 400", async () => {
    for (const badVal of [true, "", [], {}]) {
        const req = {
            user: { userId: TEST_USER_ID },
            body: { name: "TCS", qty: 1, price: badVal, mode: "BUY" }
        };
        const res = createMockRes();
        await createOrder(req, res);
        assert.equal(res.statusCode, 400);
        assert.equal(res.body.error, "VALIDATION_ERROR");
    }
});

test("Transaction Retry: retries on TransientTransactionError (code 112) and succeeds", async () => {
    const origReadyState = mongoose.connection.readyState;
    const origStartSession = mongoose.startSession;
    const origFindOne = holdingsModels.findOne;
    const origHoldingSave = holdingsModels.prototype.save;
    const origOrderSave = OrderModel.prototype.save;

    let attempts = 0;

    try {
        Object.defineProperty(mongoose.connection, "readyState", { value: 1, configurable: true });
        mongoose.startSession = async () => ({
            startTransaction: () => {},
            commitTransaction: async () => {},
            abortTransaction: async () => {},
            endSession: async () => {}
        });

        holdingsModels.findOne = async () => {
            attempts++;
            if (attempts === 1) {
                const err = new Error("WriteConflict");
                err.code = 112;
                err.hasErrorLabel = (label) => label === "TransientTransactionError";
                throw err;
            }
            return null;
        };
        holdingsModels.prototype.save = async function () {
            return this;
        };
        OrderModel.prototype.save = async function () {
            return this;
        };

        const req = {
            user: { userId: TEST_USER_ID },
            body: { name: "WIPRO", qty: 3, price: 450, mode: "BUY" }
        };
        const res = createMockRes();
        await createOrder(req, res);

        assert.equal(res.statusCode, 201);
        assert.equal(attempts, 2);
    } finally {
        Object.defineProperty(mongoose.connection, "readyState", { value: origReadyState, configurable: true });
        mongoose.startSession = origStartSession;
        holdingsModels.findOne = origFindOne;
        holdingsModels.prototype.save = origHoldingSave;
        OrderModel.prototype.save = origOrderSave;
    }
});

test("Validation: rejects explicit empty or non-string orderType with HTTP 400", async () => {
    for (const badOrderType of ["", "   ", null, 123]) {
        const req = {
            user: { userId: TEST_USER_ID },
            body: { name: "TCS", qty: 1, price: 3500, mode: "BUY", orderType: badOrderType }
        };
        const res = createMockRes();
        await createOrder(req, res);

        assert.equal(res.statusCode, 400);
        assert.equal(res.body.error, "VALIDATION_ERROR");
    }
});

test("Transaction Commit Retry: retries commitTransaction on UnknownTransactionCommitResult without re-executing order", async () => {
    const origReadyState = mongoose.connection.readyState;
    const origStartSession = mongoose.startSession;
    const origFindOne = holdingsModels.findOne;
    const origHoldingSave = holdingsModels.prototype.save;
    const origOrderSave = OrderModel.prototype.save;

    let orderSaveCount = 0;
    let commitAttempts = 0;

    try {
        Object.defineProperty(mongoose.connection, "readyState", { value: 1, configurable: true });
        mongoose.startSession = async () => ({
            startTransaction: () => {},
            commitTransaction: async () => {
                commitAttempts++;
                if (commitAttempts === 1) {
                    const err = new Error("Unknown commit result");
                    err.hasErrorLabel = (label) => label === "UnknownTransactionCommitResult";
                    throw err;
                }
            },
            abortTransaction: async () => {},
            endSession: async () => {}
        });

        holdingsModels.findOne = async () => null;
        holdingsModels.prototype.save = async function () {
            return this;
        };
        OrderModel.prototype.save = async function () {
            orderSaveCount++;
            return this;
        };

        const req = {
            user: { userId: TEST_USER_ID },
            body: { name: "HCLTECH", qty: 2, price: 1200, mode: "BUY" }
        };
        const res = createMockRes();
        await createOrder(req, res);

        assert.equal(res.statusCode, 201);
        assert.equal(commitAttempts, 2);
        assert.equal(orderSaveCount, 1); // Order must NOT be duplicated
    } finally {
        Object.defineProperty(mongoose.connection, "readyState", { value: origReadyState, configurable: true });
        mongoose.startSession = origStartSession;
        holdingsModels.findOne = origFindOne;
        holdingsModels.prototype.save = origHoldingSave;
        OrderModel.prototype.save = origOrderSave;
    }
});

test("Positions Route: /allPositions enforces authentication and user isolation", async () => {
    const express = (await import("express")).default;
    const cookieParser = (await import("cookie-parser")).default;
    const jwt = (await import("jsonwebtoken")).default;
    const positionsRoute = (await import("../routes/positionsRoute.js")).default;
    const { PositionModel } = await import("../model/PositionsModel.js");

    const origSecret = process.env.JWT_SECRET;
    const origFind = PositionModel.find;
    process.env.JWT_SECRET = "test_secret_key";

    let capturedQuery = null;
    PositionModel.find = async (query) => {
        capturedQuery = query;
        return [{ name: "TCS", qty: 5, userId: query.userId }];
    };

    const app = express();
    app.use(cookieParser());
    app.use("/", positionsRoute);

    const server = app.listen(0);
    const port = server.address().port;

    try {
        // 1. Unauthenticated request -> 401
        const unauthRes = await fetch(`http://127.0.0.1:${port}/allPositions`);
        assert.equal(unauthRes.status, 401);

        // 2. Authenticated request -> 200 and scoped to userId
        const token = jwt.sign({ userId: TEST_USER_ID }, process.env.JWT_SECRET);
        const authRes = await fetch(`http://127.0.0.1:${port}/allPositions`, {
            headers: { Cookie: `token=${token}` }
        });
        assert.equal(authRes.status, 200);
        const data = await authRes.json();
        assert.deepEqual(capturedQuery, { userId: TEST_USER_ID });
        assert.equal(data.length, 1);
    } finally {
        server.close();
        PositionModel.find = origFind;
        process.env.JWT_SECRET = origSecret;
    }
});
