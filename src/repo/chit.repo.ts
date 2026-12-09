import {
    GetCommand,
    DeleteCommand,
    PutCommand,
    QueryCommand,
    ScanCommand,
    TransactWriteCommand,
    UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { ddb } from "../utils/dynamo";
import type { AdminChitList, ChitMember, ChitScheme } from "../types/chit";

const CHITS_TABLE = process.env.CHITS_TABLE!;
const USERS_TABLE = process.env.USERS_TABLE!;

export class ChitRepository {
    async createScheme(scheme: ChitScheme) {
        await ddb.send(new PutCommand({
            TableName: CHITS_TABLE,
            Item: scheme,
            ConditionExpression: "attribute_not_exists(chitId)",
        }));
        return scheme;
    }

    async getScheme(chitId: string): Promise<ChitScheme | null> {
        const result = await ddb.send(new GetCommand({
            TableName: CHITS_TABLE,
            Key: { chitId, recordId: "SCHEME" },
        }));
        return (result.Item as ChitScheme | undefined) ?? null;
    }

    async listSchemes(): Promise<ChitScheme[]> {
        const schemes: ChitScheme[] = [];
        let exclusiveStartKey: Record<string, unknown> | undefined;
        do {
            const result = await ddb.send(new ScanCommand({
                TableName: CHITS_TABLE,
                FilterExpression: "entityType = :scheme",
                ExpressionAttributeValues: { ":scheme": "SCHEME" },
                ExclusiveStartKey: exclusiveStartKey,
            }));
            schemes.push(...(result.Items as ChitScheme[] ?? []));
            exclusiveStartKey = result.LastEvaluatedKey;
        } while (exclusiveStartKey);
        return schemes;
    }

    async listSchemesWithMemberCounts(): Promise<AdminChitList> {
        const schemes: ChitScheme[] = [];
        const memberCounts = new Map<string, number>();
        const statusCounts = {
            inProgress: 0,
            cancelled: 0,
            readyForRedemption: 0,
            redeemed: 0,
        };
        let exclusiveStartKey: Record<string, unknown> | undefined;
        do {
            const result = await ddb.send(new ScanCommand({
                TableName: CHITS_TABLE,
                FilterExpression: "#entityType IN (:scheme, :member)",
                ProjectionExpression: "#chitId, #recordId, #entityType, #name, #description, #addOn, #perks, #packageAmount, #discountType, #discountValue, #payableAmount, #tenureMonths, #monthlyAmount, #joinDeadline, #startDate, #endDate, #reminderDate, #createdAt, #updatedAt, #deletionPending, #membershipStatus, #payoutStatus, #redeemedAt",
                ExpressionAttributeNames: {
                    "#chitId": "chitId", "#recordId": "recordId", "#entityType": "entityType", "#name": "name",
                    "#description": "description", "#addOn": "addOn", "#perks": "perks", "#packageAmount": "packageAmount",
                    "#discountType": "discountType", "#discountValue": "discountValue", "#payableAmount": "payableAmount",
                    "#tenureMonths": "tenureMonths", "#monthlyAmount": "monthlyAmount", "#joinDeadline": "joinDeadline",
                    "#startDate": "startDate", "#endDate": "endDate", "#reminderDate": "reminderDate", "#createdAt": "createdAt",
                    "#updatedAt": "updatedAt", "#deletionPending": "deletionPending", "#membershipStatus": "membershipStatus",
                    "#payoutStatus": "payoutStatus", "#redeemedAt": "redeemedAt",
                },
                ExpressionAttributeValues: { ":scheme": "SCHEME", ":member": "MEMBER" },
                ConsistentRead: true,
                ExclusiveStartKey: exclusiveStartKey,
            }));
            for (const item of result.Items ?? []) {
                if (item.entityType === "SCHEME") schemes.push(item as ChitScheme);
                else if (item.entityType === "MEMBER") {
                    memberCounts.set(item.chitId, (memberCounts.get(item.chitId) ?? 0) + 1);
                    if (item.membershipStatus === "cancelled") {
                        statusCounts.cancelled += 1;
                    } else if (item.payoutStatus === "redeemed" || item.redeemedAt) {
                        statusCounts.redeemed += 1;
                    } else if (item.payoutStatus === "ready") {
                        statusCounts.readyForRedemption += 1;
                    } else {
                        statusCounts.inProgress += 1;
                    }
                }
            }
            exclusiveStartKey = result.LastEvaluatedKey;
        } while (exclusiveStartKey);
        return {
            schemes: schemes.map((scheme) => ({ ...scheme, memberCount: memberCounts.get(scheme.chitId) ?? 0 })),
            statusCounts,
        };
    }

    async getMember(chitId: string, membershipId: string): Promise<ChitMember | null> {
        let memberKey = membershipId;
        try {
            // Admin requests may send recordId values such as MEMBER#<uuid>
            // through an encoded API Gateway path segment.
            memberKey = decodeURIComponent(membershipId);
        } catch {
            // Keep the original value; the lookup below will return no match.
        }
        const result = await ddb.send(new GetCommand({
            TableName: CHITS_TABLE,
            Key: { chitId, recordId: memberKey.startsWith("MEMBER#") ? memberKey : `MEMBER#${memberKey}` },
        }));
        if (result.Item) return result.Item as ChitMember;

        // Older enrollments may have a membershipId that differs from their
        // DynamoDB recordId. Resolve those by membership identity, never by
        // userId unless that user has exactly one enrollment in this scheme.
        const members = await this.listMembers(chitId);
        const exactMatch = members.find((member) =>
            member.membershipId === memberKey || member.recordId === memberKey ||
            member.recordId === `MEMBER#${memberKey}`
        );
        if (exactMatch) return exactMatch;

        const legacyUserMatches = members.filter((member) => member.userId === memberKey);
        return legacyUserMatches.length === 1 ? legacyUserMatches[0] : null;
    }

    async createMember(member: ChitMember) {
        await ddb.send(new TransactWriteCommand({
            TransactItems: [
                {
                    ConditionCheck: {
                        TableName: CHITS_TABLE,
                        Key: { chitId: member.chitId, recordId: "SCHEME" },
                        ConditionExpression: "attribute_exists(chitId) AND attribute_not_exists(deletionPending)",
                    },
                },
                {
                    Put: {
                        TableName: CHITS_TABLE,
                        Item: member,
                        ConditionExpression: "attribute_not_exists(chitId)",
                    },
                },
            ],
        }));
        return member;
    }

    async updateMemberBeforePayment(member: ChitMember, expectedVersion: number) {
        const expressionAttributeNames: Record<string, string> = { "#version": "version" };
        const expressionAttributeValues: Record<string, unknown> = {
            ":quantity": member.quantity ?? 1,
            ":payableAmount": member.payableAmount,
            ":installments": member.installments,
            ":version": expectedVersion + 1,
            ":expectedVersion": expectedVersion,
            ":updatedAt": member.updatedAt,
            ":zero": 0,
        };
        const setFields = [
            "quantity = :quantity",
            "payableAmount = :payableAmount",
            "installments = :installments",
            "#version = :version",
            "updatedAt = :updatedAt",
        ];
        const removeFields: string[] = [];
        if (member.membershipId) {
            setFields.push("membershipId = :membershipId");
            expressionAttributeValues[":membershipId"] = member.membershipId;
        }
        if (member.selectedPerkIds?.length) {
            setFields.push("selectedPerkIds = :selectedPerkIds", "selectedPerkLabels = :selectedPerkLabels");
            expressionAttributeValues[":selectedPerkIds"] = member.selectedPerkIds;
            expressionAttributeValues[":selectedPerkLabels"] = member.selectedPerkLabels ?? [];
        } else {
            removeFields.push("selectedPerkIds", "selectedPerkLabels", "selectedPerkId", "selectedPerkLabel");
        }
        removeFields.push("discountAmount");
        await ddb.send(new UpdateCommand({
            TableName: CHITS_TABLE,
            Key: { chitId: member.chitId, recordId: member.recordId },
            UpdateExpression: `SET ${setFields.join(", ")}${removeFields.length ? ` REMOVE ${removeFields.join(", ")}` : ""}`,
            ConditionExpression: "#version = :expectedVersion AND totalPaid = :zero",
            ExpressionAttributeNames: expressionAttributeNames,
            ExpressionAttributeValues: expressionAttributeValues,
        }));
        return { ...member, version: expectedVersion + 1 };
    }

    async cancelMember(member: ChitMember, expectedVersion: number) {
        await ddb.send(new UpdateCommand({
            TableName: CHITS_TABLE,
            Key: { chitId: member.chitId, recordId: member.recordId },
            UpdateExpression:
                "SET #membershipStatus = :cancelled, cancelledAt = :cancelledAt, cancelledBy = :cancelledBy, " +
                "settlementAmount = :settlementAmount, #version = :nextVersion, updatedAt = :updatedAt " +
                "REMOVE #payoutStatus, readyForPayoutAt",
            ConditionExpression:
                "#version = :expectedVersion AND " +
                "(attribute_not_exists(#membershipStatus) OR #membershipStatus = :active)",
            ExpressionAttributeNames: {
                "#membershipStatus": "membershipStatus",
                "#version": "version",
                "#payoutStatus": "payoutStatus",
            },
            ExpressionAttributeValues: {
                ":cancelled": "cancelled",
                ":active": "active",
                ":cancelledAt": member.cancelledAt,
                ":cancelledBy": member.cancelledBy,
                ":settlementAmount": member.settlementAmount ?? 0,
                ":nextVersion": expectedVersion + 1,
                ":expectedVersion": expectedVersion,
                ":updatedAt": member.updatedAt,
            },
        }));
    }

    async deleteSchemeIfNoMembers(chitId: string) {
        await ddb.send(new UpdateCommand({
            TableName: CHITS_TABLE,
            Key: { chitId, recordId: "SCHEME" },
            UpdateExpression: "SET deletionPending = :pending",
            ConditionExpression: "attribute_exists(chitId) AND attribute_not_exists(deletionPending)",
            ExpressionAttributeValues: { ":pending": true },
        }));
        try {
            const members = await this.listMembers(chitId);
            if (members.length) throw new Error("SCHEME_HAS_MEMBERS");
            await ddb.send(new DeleteCommand({
                TableName: CHITS_TABLE,
                Key: { chitId, recordId: "SCHEME" },
                ConditionExpression: "deletionPending = :pending",
                ExpressionAttributeValues: { ":pending": true },
            }));
        } catch (error) {
            await ddb.send(new UpdateCommand({
                TableName: CHITS_TABLE,
                Key: { chitId, recordId: "SCHEME" },
                UpdateExpression: "REMOVE deletionPending",
                ConditionExpression: "deletionPending = :pending",
                ExpressionAttributeValues: { ":pending": true },
            })).catch(() => undefined);
            if (error instanceof Error && error.message === "SCHEME_HAS_MEMBERS") return false;
            throw error;
        }
        return true;
    }

    async listMembers(chitId: string): Promise<ChitMember[]> {
        const members: ChitMember[] = [];
        let exclusiveStartKey: Record<string, unknown> | undefined;
        do {
            const result = await ddb.send(new QueryCommand({
                TableName: CHITS_TABLE,
                KeyConditionExpression: "chitId = :chitId",
                FilterExpression: "entityType = :member",
                ConsistentRead: true,
                ExpressionAttributeValues: {
                    ":chitId": chitId,
                    ":member": "MEMBER",
                },
                ExclusiveStartKey: exclusiveStartKey,
            }));
            members.push(...(result.Items as ChitMember[] ?? []));
            exclusiveStartKey = result.LastEvaluatedKey;
        } while (exclusiveStartKey);
        return members;
    }

    async listMembersForUser(userId: string): Promise<ChitMember[]> {
        const members: ChitMember[] = [];
        let exclusiveStartKey: Record<string, unknown> | undefined;
        do {
            const result = await ddb.send(new QueryCommand({
                TableName: CHITS_TABLE,
                IndexName: "userId-schemeId-index",
                KeyConditionExpression: "userId = :userId",
                ExpressionAttributeValues: { ":userId": userId },
                ExclusiveStartKey: exclusiveStartKey,
            }));
            members.push(...(result.Items as ChitMember[] ?? []));
            exclusiveStartKey = result.LastEvaluatedKey;
        } while (exclusiveStartKey);
        return members;
    }

    async getUser(userId: string) {
        const result = await ddb.send(new GetCommand({
            TableName: USERS_TABLE,
            Key: { mobile: userId },
        }));
        return result.Item ?? null;
    }

    async updateMemberPayments(member: ChitMember, expectedVersion: number) {
        const expressionAttributeNames: Record<string, string> = {
            "#version": "version",
            "#payoutStatus": "payoutStatus",
        };
        const expressionAttributeValues: Record<string, unknown> = {
            ":installments": member.installments,
            ":totalPaid": member.totalPaid,
            ":payableAmount": member.payableAmount,
            ":nextVersion": expectedVersion + 1,
            ":expectedVersion": expectedVersion,
            ":updatedAt": member.updatedAt,
        };
        const setFields = [
            "installments = :installments",
            "totalPaid = :totalPaid",
            "payableAmount = :payableAmount",
            "#version = :nextVersion",
            "updatedAt = :updatedAt",
        ];
        const removeFields: string[] = [];
        if (member.payoutStatus === "ready" && member.readyForPayoutAt) {
            setFields.push("#payoutStatus = :payoutStatus", "readyForPayoutAt = :readyForPayoutAt");
            expressionAttributeValues[":payoutStatus"] = member.payoutStatus;
            expressionAttributeValues[":readyForPayoutAt"] = member.readyForPayoutAt;
        } else {
            removeFields.push("#payoutStatus", "readyForPayoutAt");
        }
        await ddb.send(new UpdateCommand({
            TableName: CHITS_TABLE,
            Key: {
                chitId: member.chitId,
                recordId: member.recordId,
            },
            UpdateExpression: `SET ${setFields.join(", ")}${removeFields.length ? ` REMOVE ${removeFields.join(", ")}` : ""}`,
            ConditionExpression: "#version = :expectedVersion",
            ExpressionAttributeNames: expressionAttributeNames,
            ExpressionAttributeValues: expressionAttributeValues,
        }));
        return { ...member, version: expectedVersion + 1 };
    }

    async markMemberRedeemed(member: ChitMember, expectedVersion: number) {
        await ddb.send(new UpdateCommand({
            TableName: CHITS_TABLE,
            Key: { chitId: member.chitId, recordId: member.recordId },
            UpdateExpression:
                "SET #payoutStatus = :redeemed, redeemedAt = :redeemedAt, redeemedBy = :redeemedBy, redemptionComment = :redemptionComment, redemptionHistory = :redemptionHistory, " +
                "#version = :nextVersion, updatedAt = :updatedAt",
            ConditionExpression:
                "#version = :expectedVersion AND #payoutStatus = :ready AND " +
                "(attribute_not_exists(#membershipStatus) OR #membershipStatus = :active) AND " +
                "attribute_not_exists(redeemedAt)",
            ExpressionAttributeNames: {
                "#payoutStatus": "payoutStatus",
                "#version": "version",
                "#membershipStatus": "membershipStatus",
            },
            ExpressionAttributeValues: {
                ":redeemed": "redeemed",
                ":ready": "ready",
                ":active": "active",
                ":redeemedAt": member.redeemedAt,
                ":redeemedBy": member.redeemedBy,
                ":redemptionComment": member.redemptionComment,
                ":redemptionHistory": member.redemptionHistory ?? [],
                ":nextVersion": expectedVersion + 1,
                ":expectedVersion": expectedVersion,
                ":updatedAt": member.updatedAt,
            },
        }));
        return { ...member, version: expectedVersion + 1 };
    }

    async revertMemberRedeemed(member: ChitMember, expectedVersion: number) {
        await ddb.send(new UpdateCommand({
            TableName: CHITS_TABLE,
            Key: { chitId: member.chitId, recordId: member.recordId },
            UpdateExpression:
                "SET #payoutStatus = :ready, #redemptionHistory = :redemptionHistory, " +
                "#version = :nextVersion, updatedAt = :updatedAt " +
                "REMOVE #redeemedAt, #redeemedBy, #redemptionComment",
            ConditionExpression:
                "#version = :expectedVersion AND " +
                "(#payoutStatus = :redeemed OR attribute_exists(#redeemedAt)) AND " +
                "(attribute_not_exists(#membershipStatus) OR #membershipStatus = :active)",
            ExpressionAttributeNames: {
                "#payoutStatus": "payoutStatus",
                "#version": "version",
                "#membershipStatus": "membershipStatus",
                "#redeemedAt": "redeemedAt",
                "#redeemedBy": "redeemedBy",
                "#redemptionComment": "redemptionComment",
                "#redemptionHistory": "redemptionHistory",
            },
            ExpressionAttributeValues: {
                ":ready": "ready",
                ":redeemed": "redeemed",
                ":active": "active",
                ":redemptionHistory": member.redemptionHistory ?? [],
                ":nextVersion": expectedVersion + 1,
                ":expectedVersion": expectedVersion,
                ":updatedAt": member.updatedAt,
            },
        }));
        return { ...member, version: expectedVersion + 1 };
    }

    async markMemberReminderSent(
        chitId: string,
        membershipId: string,
        month: string,
        sentAt: string
    ) {
        await ddb.send(new UpdateCommand({
            TableName: CHITS_TABLE,
            Key: { chitId, recordId: membershipId.startsWith("MEMBER#") ? membershipId : `MEMBER#${membershipId}` },
            UpdateExpression: "SET reminderSentAt = :sentAt, reminderSentMonth = :month",
            ConditionExpression: "attribute_not_exists(reminderSentMonth) OR reminderSentMonth <> :month",
            ExpressionAttributeValues: { ":sentAt": sentAt, ":month": month },
        }));
    }
}
