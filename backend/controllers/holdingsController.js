import { holdingsModels } from "../model/HoldingsModel.js";

export const getAllHoldings = async (req, res) => {
    try {
        const userId = req.user?.userId || req.user?._id;
        if (!userId) {
            return res.status(401).json({
                message: "Authentication required",
                error: "AUTHENTICATION_ERROR"
            });
        }

        const holdings = await holdingsModels.find({ userId });
        return res.json(holdings);
    } catch (err) {
        console.error("Error fetching holdings:", err);
        return res.status(500).json({
            message: "Unable to fetch holdings. Please try again.",
            error: "INTERNAL_SERVER_ERROR"
        });
    }
};