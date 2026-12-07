import { ChitError } from "../types/chit";
import {
    AdminChitCreditReportRepository,
    type ChitCreditReport,
} from "../repo/adminChitCreditReport.repo";

const repository = new AdminChitCreditReportRepository();

function isValidDate(value: string) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const date = new Date(`${value}T00:00:00.000Z`);
    return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export class AdminChitCreditReportService {
    async getReport(fromDate: string, toDate: string, paymentAccountId?: string): Promise<ChitCreditReport> {
        if (!isValidDate(fromDate) || !isValidDate(toDate)) {
            throw new ChitError("Valid from and to dates are required.", 400);
        }
        if (fromDate > toDate) {
            throw new ChitError("From Date cannot be greater than To Date.", 400);
        }

        return repository.getChitCreditReport({
            fromDate,
            toDate,
            ...(paymentAccountId ? { paymentAccountId } : {}),
        });
    }
}
