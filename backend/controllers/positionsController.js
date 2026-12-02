import { PositionModel } from "../model/PositionsModel.js";

export const getAllPositions = async (req, res) => {
    try {
        const userId = req.user?.userId || req.user?._id;
        if (!userId) {
            return res.status(401).json({
                message: "Authentication required",
                error: "AUTHENTICATION_ERROR"
            });
        }

        const positions = await PositionModel.find({ userId });
        return res.json(positions);
    } catch (err) {
        console.error("Error fetching positions:", err);
        return res.status(500).json({
            message: "Unable to fetch positions. Please try again.",
            error: "INTERNAL_SERVER_ERROR"
        });
    }
};