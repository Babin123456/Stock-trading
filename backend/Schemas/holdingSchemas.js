import { Schema } from "mongoose";

export const HoldingsSchema = new Schema({
    userId: {
        type: Schema.Types.ObjectId,
        ref: "User",
        required: true,
        index: true
    },
    name: {
        type: String,
        required: true
    },
    qty: {
        type: Number,
    },
    avg: {
        type: Number,
    },
    price: {
        type: Number,
    },
    net: {
        type: String
    },
    day: {
        type: String
    }
});

HoldingsSchema.index({ userId: 1, name: 1 }, { unique: true });
