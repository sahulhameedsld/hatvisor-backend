const mongoose = require("mongoose");
const {
    sameId,
    fail,
    objectId,
    getWritableDashboardProject
} = require("./projectDashboardService");
const {
    notifyManualReorder
} = require("./companyInventoryRoutes");

/* ================= PROJECT STOCK REORDER ================= */

async function requestStockReorder(args) {
    const { User, projectId, body } = args;
    if (body.confirmed !== true) {
        fail("Reorder confirmation required");
    }
    const stockItemId = objectId(body.stockItemId);
    const session = await mongoose.startSession();
    let answer = "";
    try {
        await session.withTransaction(async () => {
            /* ================= PROJECT VALIDATION ================= */
            const { project } = await getWritableDashboardProject({
                ...args,
                session
            });
            /* ================= FIND MATERIAL ================= */
            const stock = (
                project.materialStock || []
            ).find(item =>
                sameId(item._id, stockItemId)
            );
            if (!stock) {
                fail("Material not found", 404);
            }
            if (stock.reOrder === true) {
                fail("Reorder already requested for this material", 409);
            }
            /* ================= FIND ACTUAL SUPPLIER ================= */
            const supplier = await User.findOne({
                role: "company",
                supplyData: {
                    $elemMatch: {
                        _id: stockItemId,
                        "toDetails.id": projectId,
                        materialId: stock.materialId,
                        dispatchStatus: "delivered"
                    }
                }
            })
                .select("_id")
                .session(session)
                .lean();
            if (!supplier) {
                fail("Reorder is available only after delivery is confirmed.", 409);
            }
            /* ================= REORDER NOTE ================= */
            const note = String(body.note || "")
                .trim()
                .slice(0, 1000) ||
                `Reorder requested for ${stock.materialName}.`;
            /* ================= UPDATE PROJECT STOCK ================= */
            const result = await User.updateMany(
                {
                    projectData: {
                        $elemMatch: {
                            projectId,
                            "materialStock._id": stockItemId
                        }
                    }
                },
                {
                    $set: {
                        "projectData.$[p].materialStock.$[s].reOrder": true,
                        "projectData.$[p].materialStock.$[s].reorderRequestedAt": new Date(),
                        "projectData.$[p].materialStock.$[s].note": note
                    }
                },
                {
                    session,
                    arrayFilters: [
                        {
                            "p.projectId": projectId
                        },
                        {
                            "s._id": stockItemId
                        }
                    ]
                }
            );
            if (!result.modifiedCount) {
                fail("Unable to update reorder request");
            }
            /* ================= SUPPLIER NOTIFICATION ================= */
            await notifyManualReorder(
                User,
                projectId,
                stockItemId,
                session
            );
            /* ================= SUCCESS RESPONSE ================= */
            answer = `${stock.materialName} reorder requested successfully for ${project.projectName}.`;
        });
        return {
            success: true,
            answer
        };
    } finally {
        await session.endSession();
    }
}

/* ================= EXPORT ================= */

module.exports = {
    requestStockReorder
};