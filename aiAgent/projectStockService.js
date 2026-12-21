const mongoose = require("mongoose");
const { sameId, fail, objectId, getWritableDashboardProject } = require("./projectDashboardService");
const {
    notifyProjectDashboard
} = require("./projectDashboardNotificationService");
async function requestStockReorder(args) {
    const { User, context, projectId, body } = args;
    if (body.confirmed !== true) {
        fail("Reorder confirmation required");
    }
    const stockItemId = objectId(body.stockItemId);
    const session = await mongoose.startSession();
    let answer = "";
    try {
        await session.withTransaction(async () => {
            const { company, project } = await getWritableDashboardProject({
                ...args,
                session
            });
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
            const supply = (company.supplyData || []).find(
                item => sameId(item._id, stockItemId)
            );
            if (supply?.dispatchStatus !== "delivered") {
                fail("Reorder is available only after delivery is confirmed.", 409);
            }
            const note = String(body.note || "")
                .trim()
                .slice(0, 1000) || `Reorder requested for ${stock.materialName}.`;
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
            const inventoryEmployees = await User.find({
                usedBy: String(context.companyId),
                role: "customer",
                isActiveForVendor: true
            })
            .select("_id subRole")
            .session(session)
            .lean();
            const recipients = [
                context.companyId,
                ...inventoryEmployees
                    .filter(employee =>
                        [
                            "superadmin",
                            "admin",
                            "inventorymanager"
                        ].includes(
                            String(employee.subRole || "")
                                .toLowerCase()
                                .replace(/\s+/g, "")
                        )
                    )
                    .map(employee => employee._id)
            ];
            await notifyProjectDashboard({
                User,
                context,
                project,
                type: "material_reorder",
                title: "Material Reorder Request",
                message: `${stock.materialName} reorder requested for ${project.projectName}.`,
                recipientIds: recipients,
                session
            });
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

module.exports = {
    requestStockReorder
};