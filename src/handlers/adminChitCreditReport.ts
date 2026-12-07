import { ChitError } from "../types/chit";
import { AdminChitCreditReportService } from "../services/adminChitCreditReport.service";
import { verifyJwt } from "../utils/auth";

const service = new AdminChitCreditReportService();

function response(statusCode: number, body: unknown) {
    return {
        statusCode,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
    };
}

export const handler = async (event: any) => {
    try {
        const payload = verifyJwt(event);
        if (String(payload.role).toLowerCase() !== "admin") {
            return response(403, { message: "Forbidden." });
        }

        const fromDate = String(event.queryStringParameters?.fromDate ?? "");
        const toDate = String(event.queryStringParameters?.toDate ?? "");
        const paymentAccountId = String(event.queryStringParameters?.paymentAccountId ?? "").trim();

        const report = await service.getReport(
            fromDate,
            toDate,
            paymentAccountId || undefined
        );
        return response(200, report);
    } catch (error) {
        if (error instanceof ChitError) {
            return response(error.statusCode, { message: error.message });
        }
        if (
            error instanceof Error &&
            (error.message === "Missing Authorization header" ||
                error.message === "Invalid token payload" ||
                error.name === "JsonWebTokenError" ||
                error.name === "TokenExpiredError")
        ) {
            return response(401, { message: "Unauthorized." });
        }
        console.error("Chit credit report request failed", error);
        return response(500, { message: "Unable to load the chit credit report." });
    }
};
