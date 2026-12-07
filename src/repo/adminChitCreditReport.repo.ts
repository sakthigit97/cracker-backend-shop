import { ScanCommand } from "@aws-sdk/lib-dynamodb";
import { ddb } from "../utils/dynamo";
import type { ChitInstallment } from "../types/chit";

const CHITS_TABLE = process.env.CHITS_TABLE!;

interface ChitReportRecord {
    entityType: "SCHEME" | "MEMBER";
    chitId: string;
    name?: string;
    phone?: string;
    installments?: ChitInstallment[];
}

interface ChitCreditPayment {
    paymentId?: string;
    chitId: string;
    schemeName: string;
    memberName: string;
    memberPhone: string;
    dueDate: string;
    receivedDate: string;
    receivedBy?: string;
    paymentAccountId: string;
    paymentAccountName: string;
    amount: number;
    note?: string;
}

export interface ChitCreditReport {
    accounts: {
        paymentAccountId: string;
        paymentAccountName: string;
        paymentCount: number;
        totalAmount: number;
    }[];
    payments: ChitCreditPayment[];
    totals: {
        paymentCount: number;
        totalAmount: number;
        accountCount: number;
    };
}

export interface ChitCreditReportFilters {
    fromDate: string;
    toDate: string;
    paymentAccountId?: string;
}

export class AdminChitCreditReportRepository {
    async getChitCreditReport(filters: ChitCreditReportFilters): Promise<ChitCreditReport> {
        const schemeNames = new Map<string, string>();
        const accountSummary = new Map<string, ChitCreditReport["accounts"][number]>();
        const payments: ChitCreditPayment[] = [];
        let exclusiveStartKey: Record<string, unknown> | undefined;

        do {
            const result = await ddb.send(new ScanCommand({
                TableName: CHITS_TABLE,
                FilterExpression: "#entityType IN (:scheme, :member)",
                ProjectionExpression: "#entityType, #chitId, #name, #phone, #installments",
                ExpressionAttributeNames: {
                    "#entityType": "entityType",
                    "#chitId": "chitId",
                    "#name": "name",
                    "#phone": "phone",
                    "#installments": "installments",
                },
                ExpressionAttributeValues: {
                    ":scheme": "SCHEME",
                    ":member": "MEMBER",
                },
                ExclusiveStartKey: exclusiveStartKey,
            }));
            for (const record of result.Items as ChitReportRecord[] ?? []) {
                if (record.entityType === "SCHEME") {
                    schemeNames.set(record.chitId, record.name || "Chit scheme");
                    continue;
                }

                for (const installment of record.installments ?? []) {
                    for (const payment of installment.paymentHistory ?? []) {
                        const receivedDate = payment.receivedDate || payment.receivedAt?.slice(0, 10);
                        if (!receivedDate || receivedDate < filters.fromDate || receivedDate > filters.toDate) continue;

                        const paymentAccountId = payment.paidIntoAccountId?.trim() || payment.paidIntoAccount?.trim();
                        if (!paymentAccountId || (filters.paymentAccountId && paymentAccountId !== filters.paymentAccountId)) continue;

                        const amount = Number(payment.amount);
                        if (!Number.isFinite(amount) || amount <= 0) continue;

                        const paymentAccountName = payment.paidIntoAccount?.trim() || paymentAccountId;
                        payments.push({
                            ...(payment.paymentId ? { paymentId: payment.paymentId } : {}),
                            chitId: record.chitId,
                            schemeName: "Chit scheme",
                            memberName: record.name || "Customer",
                            memberPhone: record.phone || "",
                            dueDate: installment.dueDate,
                            receivedDate,
                            ...(payment.receivedBy ? { receivedBy: payment.receivedBy } : {}),
                            paymentAccountId,
                            paymentAccountName,
                            amount,
                            ...(payment.note ? { note: payment.note } : {}),
                        });

                        const summary = accountSummary.get(paymentAccountId) ?? {
                            paymentAccountId,
                            paymentAccountName,
                            paymentCount: 0,
                            totalAmount: 0,
                        };
                        summary.paymentCount += 1;
                        summary.totalAmount += amount;
                        accountSummary.set(paymentAccountId, summary);
                    }
                }
            }
            exclusiveStartKey = result.LastEvaluatedKey;
        } while (exclusiveStartKey);

        for (const payment of payments) {
            payment.schemeName = schemeNames.get(payment.chitId) || "Chit scheme";
        }

        payments.sort((a, b) =>
            b.receivedDate.localeCompare(a.receivedDate) ||
            b.dueDate.localeCompare(a.dueDate)
        );
        const accounts = Array.from(accountSummary.values())
            .map((account) => ({
                ...account,
                totalAmount: Math.round((account.totalAmount + Number.EPSILON) * 100) / 100,
            }))
            .sort((a, b) => b.totalAmount - a.totalAmount);
        const totalAmount = Math.round(
            (payments.reduce((sum, payment) => sum + payment.amount, 0) + Number.EPSILON) * 100
        ) / 100;

        return {
            accounts,
            payments,
            totals: {
                paymentCount: payments.length,
                totalAmount,
                accountCount: accounts.length,
            },
        };
    }
}
