import { randomUUID } from "crypto";
import { ChitError } from "../types/chit";
import type {
    ChitDiscountType,
    ChitInstallment,
    ChitMember,
    ChitPerk,
    ChitScheme,
} from "../types/chit";
import { ChitRepository } from "../repo/chit.repo";
import { AdminConfigRepo } from "../repo/adminConfig.repo";
import { NotificationService } from "../utils/notification.service";

interface CreateChitInput {
    name: string;
    description?: string;
    addOn?: string;
    perks?: {
        kind: "benefit" | "discount";
        label?: string;
        discountType?: ChitDiscountType;
        discountValue?: number;
    }[];
    maxSelectablePerks?: number;
    packageAmount: number;
    discountType?: ChitDiscountType;
    discountValue?: number;
    tenureMonths: number;
    startDate: string;
}

function isDate(value: string) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const date = new Date(`${value}T00:00:00.000Z`);
    return !Number.isNaN(date.getTime()) &&
        date.toISOString().slice(0, 10) === value;
}

function todayInIndia() {
    const parts = new Intl.DateTimeFormat("en-CA", {
        timeZone: "Asia/Kolkata",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
    }).formatToParts(new Date());
    const datePart = (type: string) =>
        parts.find((part) => part.type === type)?.value ?? "";
    return `${datePart("year")}-${datePart("month")}-${datePart("day")}`;
}

function addMonths(dateString: string, months: number) {
    const [year, month, day] = dateString.split("-").map(Number);
    const targetMonth = month - 1 + months;
    const targetYear = year + Math.floor(targetMonth / 12);
    const normalizedMonth = ((targetMonth % 12) + 12) % 12;
    const lastDay = new Date(Date.UTC(targetYear, normalizedMonth + 1, 0)).getUTCDate();
    const targetDay = Math.min(day, lastDay);
    return [
        targetYear,
        String(normalizedMonth + 1).padStart(2, "0"),
        String(targetDay).padStart(2, "0"),
    ].join("-");
}

function addMonthsOnFifth(dateString: string, months: number) {
    const monthDate = addMonths(`${dateString.slice(0, 7)}-01`, months);
    return `${monthDate.slice(0, 7)}-05`;
}

function currentDateInIndia() {
    const parts = new Intl.DateTimeFormat("en-CA", {
        timeZone: "Asia/Kolkata",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
    }).formatToParts(new Date());
    const datePart = (type: string) =>
        parts.find((part) => part.type === type)?.value ?? "";
    return `${datePart("year")}-${datePart("month")}-${datePart("day")}`;
}

function lastDayOfMonth(dateString: string) {
    const [year, month] = dateString.split("-").map(Number);
    const day = new Date(Date.UTC(year, month, 0)).getUTCDate();
    return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function money(value: number) {
    return Math.round((value + Number.EPSILON) * 100) / 100;
}

function installmentsFor(scheme: ChitScheme): ChitInstallment[] {
    const installments: ChitInstallment[] = [];
    let remaining = scheme.payableAmount;
    const count = scheme.tenureMonths ?? Math.ceil(scheme.payableAmount / scheme.monthlyAmount);
    if (!Number.isInteger(count) || count < 1 || count > 600) {
        throw new ChitError("The scheme must have between 1 and 600 monthly installments.", 400);
    }
    for (let offset = 0; offset < count; offset += 1) {
        const dueDate = offset === 0
            ? lastDayOfMonth(scheme.startDate)
            : addMonthsOnFifth(scheme.startDate, offset);
        if (dueDate > scheme.endDate) {
            throw new ChitError(
                "The payment end date does not allow enough monthly installments to reach the scheme amount.",
                400
            );
        }
        const amount = offset === count - 1
            ? money(remaining)
            : money(Math.min(scheme.monthlyAmount, remaining));
        if (amount <= 0) {
            throw new ChitError("The scheme amount is too small for the selected tenure.", 400);
        }
        installments.push({
            dueDate,
            amount,
            paidAmount: 0,
            status: "pending",
            paymentHistory: [],
        });
        remaining = money(remaining - amount);
    }
    if (remaining !== 0) throw new ChitError("Installment amounts do not cover the full scheme amount.", 400);
    return installments;
}

export class ChitService {
    constructor(
        private repo = new ChitRepository(),
        private notificationService = new NotificationService(),
        private configRepo = new AdminConfigRepo()
    ) { }

    async createScheme(input: CreateChitInput) {
        if (typeof input.name !== "string" || input.name.length > 100) {
            throw new ChitError("Scheme name must be a string of at most 100 characters.", 400);
        }
        if (
            input.description !== undefined &&
            (typeof input.description !== "string" || input.description.length > 300)
        ) {
            throw new ChitError("Description must be a string of at most 300 characters.", 400);
        }
        const name = input.name.trim();
        if (!name) throw new ChitError("Scheme name is required.", 400);
        if (input.addOn !== undefined && (typeof input.addOn !== "string" || input.addOn.length > 160)) throw new ChitError("Add-on text must be at most 160 characters.", 400);
        if (!Number.isFinite(input.packageAmount) || input.packageAmount <= 0) {
            throw new ChitError("Package amount must be greater than zero.", 400);
        }
        if (!Number.isInteger(input.tenureMonths) || input.tenureMonths < 1 || input.tenureMonths > 12) {
            throw new ChitError("Tenure must be between 1 and 12 months.", 400);
        }
        const legacyDiscountType = input.discountType ?? "flat";
        const legacyDiscountValue = input.discountValue ?? 0;
        if (!["flat", "percentage"].includes(legacyDiscountType)) {
            throw new ChitError("Discount type must be flat or percentage.", 400);
        }
        if (!Number.isFinite(legacyDiscountValue) || legacyDiscountValue < 0) {
            throw new ChitError("Discount must be a valid non-negative amount.", 400);
        }
        if (legacyDiscountType === "percentage" && legacyDiscountValue > 100) {
            throw new ChitError("Percentage discount cannot exceed 100%.", 400);
        }
        if (legacyDiscountType === "flat" && legacyDiscountValue > input.packageAmount) {
            throw new ChitError("Flat discount cannot exceed the package amount.", 400);
        }
        if (!isDate(input.startDate)) {
            throw new ChitError("Payment start date must be a valid date.", 400);
        }
        const joinDeadline = lastDayOfMonth(input.startDate);
        let perks: ChitPerk[];
        if (input.perks !== undefined) {
            if (!Array.isArray(input.perks) || input.perks.length > 10) {
                throw new ChitError("Add up to 10 perks to a scheme.", 400);
            }
            perks = input.perks.map((draft, index) => {
                if (!draft || !["benefit", "discount"].includes(draft.kind)) {
                    throw new ChitError("Each perk must be either a benefit or a discount.", 400);
                }
                if (draft.kind === "benefit") {
                    const label = draft.label?.trim();
                    if (!label || label.length > 160) throw new ChitError("Text perks must contain 1 to 160 characters.", 400);
                    return { id: `benefit-${index + 1}`, label, kind: "benefit" };
                }
                const discountType = draft.discountType;
                const discountValue = Number(draft.discountValue);
                if (!discountType || !["flat", "percentage"].includes(discountType) || !Number.isFinite(discountValue) || discountValue <= 0) {
                    throw new ChitError("Discount perks need a valid flat or percentage value greater than zero.", 400);
                }
                if (discountType === "percentage" && discountValue >= 100) throw new ChitError("Percentage discounts must be less than 100%.", 400);
                const discountAmount = discountType === "percentage" ? input.packageAmount * discountValue / 100 : discountValue;
                if (discountAmount >= input.packageAmount) throw new ChitError("A discount perk must leave a positive payable amount.", 400);
                const value = money(discountValue);
                return {
                    id: `discount-${index + 1}`,
                    label: discountType === "percentage" ? `${value}% discount` : `₹${value.toLocaleString("en-IN")} discount`,
                    kind: "discount",
                    discountType,
                    discountValue: value,
                };
            });
        } else {
            const benefitLabels = input.addOn?.trim() ? [input.addOn.trim()] : [];
            perks = benefitLabels.map((label, index) => ({ id: `benefit-${index + 1}`, label, kind: "benefit" }));
            if (legacyDiscountValue > 0) {
                const discountAmount = legacyDiscountType === "flat" ? legacyDiscountValue : input.packageAmount * legacyDiscountValue / 100;
                if (discountAmount >= input.packageAmount) throw new ChitError("A discount perk must leave a positive payable amount.", 400);
                perks.push({
                    id: "discount-legacy",
                    label: legacyDiscountType === "percentage" ? `${legacyDiscountValue}% discount` : `₹${legacyDiscountValue.toLocaleString("en-IN")} discount`,
                    kind: "discount",
                    discountType: legacyDiscountType,
                    discountValue: money(legacyDiscountValue),
                });
            }
        }
        const maxSelectablePerks = input.maxSelectablePerks ?? (perks.length > 0 ? 1 : 0);
        if (
            !Number.isInteger(maxSelectablePerks) ||
            maxSelectablePerks < 0 ||
            maxSelectablePerks > perks.length ||
            (perks.length > 0 && maxSelectablePerks < 1)
        ) {
            throw new ChitError("Maximum selectable perks must be between 1 and the number of perks in the scheme.", 400);
        }
        const defaultDiscount = perks.find((perk) => perk.kind === "discount");
        const payableAmount = money(input.packageAmount);
        const monthlyAmount = Math.floor((payableAmount / input.tenureMonths + Number.EPSILON) * 100) / 100;
        const endDate = input.tenureMonths === 1
            ? joinDeadline
            : addMonthsOnFifth(input.startDate, input.tenureMonths - 1);
        const reminderDate = `${input.startDate.slice(0, 7)}-03`;

        const now = new Date().toISOString();
        const scheme: ChitScheme = {
            chitId: randomUUID(),
            recordId: "SCHEME",
            entityType: "SCHEME",
            name,
            ...(input.description?.trim()
                ? { description: input.description.trim() }
                : {}),
            ...(perks.find((perk) => perk.kind === "benefit") ? { addOn: perks.find((perk) => perk.kind === "benefit")!.label } : {}),
            perks,
            maxSelectablePerks,
            packageAmount: money(input.packageAmount),
            discountType: defaultDiscount?.discountType ?? legacyDiscountType,
            discountValue: defaultDiscount?.discountValue ?? money(legacyDiscountValue),
            payableAmount,
            tenureMonths: input.tenureMonths,
            monthlyAmount,
            joinDeadline,
            startDate: input.startDate,
            endDate,
            reminderDate,
            createdAt: now,
            updatedAt: now,
        };
        installmentsFor(scheme);
        return this.repo.createScheme(scheme);
    }

    async listAvailableSchemes() {
        const today = todayInIndia();
        return (await this.repo.listSchemes())
            .filter((scheme) =>
                !scheme.deletionPending &&
                scheme.endDate >= today &&
                (scheme.joinDeadline >= today || scheme.startDate <= today)
            )
            .sort((a, b) => a.startDate.localeCompare(b.startDate));
    }

    async listAdminSchemes() {
        const result = await this.repo.listSchemesWithMemberCounts();
        return {
            ...result,
            schemes: result.schemes.sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
        };
    }

    private resolveSelectedPerks(scheme: ChitScheme, perkIds?: string[]) {
        const perks = scheme.perks ?? [];
        const selectedIds = perkIds ?? (perks.length === 1 ? [perks[0].id] : []);
        if (!Array.isArray(selectedIds) || selectedIds.some((id) => typeof id !== "string")) {
            throw new ChitError("Selected perks must be a list of available scheme perks.", 400);
        }
        if (new Set(selectedIds).size !== selectedIds.length) {
            throw new ChitError("A scheme perk cannot be selected more than once.", 400);
        }
        const maximum = scheme.maxSelectablePerks ?? (perks.length > 0 ? 1 : 0);
        if (selectedIds.length > maximum || (perks.length > 0 && selectedIds.length === 0)) {
            throw new ChitError(`Choose between 1 and ${maximum} scheme perks before joining.`, 400);
        }
        const selected = selectedIds.map((id) => perks.find((perk) => perk.id === id));
        if (selected.some((perk) => !perk)) {
            throw new ChitError("One or more selected scheme perks are unavailable.", 400);
        }
        return selected.filter((perk): perk is ChitPerk => perk !== undefined);
    }

    async joinScheme(chitId: string, userId: string, quantity = 1, perkIds?: string[]) {
        const scheme = await this.repo.getScheme(chitId);
        if (!scheme) throw new ChitError("Scheme not found.", 404);
        const today = todayInIndia();
        if (today > scheme.joinDeadline) {
            throw new ChitError("The joining period for this scheme has closed.", 409);
        }
        if (today > scheme.endDate) {
            throw new ChitError("This scheme is no longer available to join.", 409);
        }
        if (!Number.isSafeInteger(quantity) || quantity < 1) throw new ChitError("Quantity must be a positive whole number.", 400);
        const user = await this.repo.getUser(userId);
        if (!user) throw new ChitError("User profile not found.", 404);

        const selectedPerks = this.resolveSelectedPerks(scheme, perkIds);
        const totalPayable = money(scheme.packageAmount * quantity);
        if (!Number.isFinite(totalPayable) || totalPayable <= 0 || totalPayable < (scheme.tenureMonths ?? 1) / 100) {
            throw new ChitError("The selected perk makes the payable amount too small for this tenure.", 400);
        }
        const memberScheme = {
            ...scheme,
            payableAmount: totalPayable,
            monthlyAmount: Math.floor((totalPayable / (scheme.tenureMonths ?? 1) + Number.EPSILON) * 100) / 100,
        };
        const now = new Date().toISOString();
        const membershipId = randomUUID();
        return this.repo.createMember({
            chitId,
            membershipId,
            recordId: `MEMBER#${membershipId}`,
            entityType: "MEMBER",
            schemeId: chitId,
            userId,
            name: String(user.name ?? ""),
            phone: userId,
            ...(typeof user.email === "string" && user.email
                ? { email: user.email }
                : {}),
            joinedAt: now,
            quantity,
            ...(selectedPerks.length ? {
                selectedPerkIds: selectedPerks.map((perk) => perk.id),
                selectedPerkLabels: selectedPerks.map((perk) => perk.label),
            } : {}),
            membershipStatus: "active",
            payableAmount: totalPayable,
            totalPaid: 0,
            installments: installmentsFor(memberScheme),
            version: 1,
            updatedAt: now,
        });
    }

    async listMySchemes(userId: string) {
        const memberships = await this.repo.listMembersForUser(userId);
        return Promise.all(memberships.map(async (member) => ({
            member,
            scheme: await this.repo.getScheme(member.chitId),
        })));
    }

    async listMembers(chitId: string) {
        const scheme = await this.repo.getScheme(chitId);
        if (!scheme) throw new ChitError("Scheme not found.", 404);
        return {
            scheme,
            members: await this.repo.listMembers(chitId),
        };
    }

    private hasNoPayments(member: ChitMember) {
        return member.totalPaid === 0 && member.installments.every((item) =>
            item.paidAmount === 0 && item.status === "pending" && item.paymentHistory.length === 0
        );
    }

    async updateMembership(
        chitId: string,
        membershipId: string,
        actorId: string,
        isAdmin: boolean,
        quantity: number,
        perkIds?: string[]
    ) {
        const member = await this.repo.getMember(chitId, membershipId);
        if (!member) throw new ChitError("Scheme membership not found.", 404);
        if (member.membershipStatus === "cancelled") throw new ChitError("A cancelled enrollment cannot be changed.", 409);
        if (!isAdmin && member.userId !== actorId) throw new ChitError("Forbidden.", 403);
        if (!this.hasNoPayments(member)) throw new ChitError("A membership cannot be changed after its first payment.", 409);
        if (!Number.isSafeInteger(quantity) || quantity < 1) throw new ChitError("Quantity must be a positive whole number.", 400);
        const scheme = await this.repo.getScheme(chitId);
        if (!scheme) throw new ChitError("Scheme not found.", 404);
        const selectedPerks = this.resolveSelectedPerks(scheme, perkIds);
        const payableAmount = money(scheme.packageAmount * quantity);
        const membershipScheme = {
            ...scheme,
            payableAmount,
            monthlyAmount: Math.floor((payableAmount / (scheme.tenureMonths ?? 1) + Number.EPSILON) * 100) / 100,
        };
        return this.repo.updateMemberBeforePayment({
            ...member,
            quantity,
            selectedPerkIds: selectedPerks.map((perk) => perk.id),
            selectedPerkLabels: selectedPerks.map((perk) => perk.label),
            payableAmount,
            installments: installmentsFor(membershipScheme),
            updatedAt: new Date().toISOString(),
        }, member.version);
    }

    async cancelMembership(chitId: string, membershipId: string, actorId: string, isAdmin: boolean) {
        const member = await this.repo.getMember(chitId, membershipId);
        if (!member) throw new ChitError("Scheme membership not found.", 404);
        if (!isAdmin && member.userId !== actorId) throw new ChitError("Forbidden.", 403);
        if (member.membershipStatus === "cancelled") throw new ChitError("This enrollment has already been cancelled.", 409);
        if (member.payoutStatus === "redeemed" || member.redeemedAt) {
            throw new ChitError("A redeemed enrollment cannot be cancelled.", 409);
        }
        if (!isAdmin && !this.hasNoPayments(member)) {
            throw new ChitError("An enrollment cannot be cancelled by a customer after its first payment.", 409);
        }
        const settlementAmount = money(member.installments
            .filter((installment) => installment.status === "paid")
            .reduce((total, installment) => total + installment.paidAmount, 0));
        const cancelledAt = new Date().toISOString();
        await this.repo.cancelMember({
            ...member,
            membershipStatus: "cancelled",
            cancelledAt,
            cancelledBy: actorId,
            settlementAmount,
            updatedAt: cancelledAt,
        }, member.version);
        return { success: true, settlementAmount };
    }

    async markRedeemed(chitId: string, membershipId: string, adminId: string, comment: string) {
        if (typeof comment !== "string" || !comment.trim() || comment.trim().length > 200) {
            throw new ChitError("Enter a redemption comment of up to 200 characters.", 400);
        }
        const member = await this.repo.getMember(chitId, membershipId);
        if (!member) throw new ChitError("Scheme membership not found.", 404);
        if (member.membershipStatus === "cancelled") {
            throw new ChitError("A cancelled enrollment cannot be marked as redeemed.", 409);
        }
        if (member.payoutStatus === "redeemed" || member.redeemedAt) {
            throw new ChitError("This enrollment has already been marked as redeemed.", 409);
        }
        const complete = member.installments.every(
            (item) => item.status === "paid" && item.paidAmount >= item.amount
        );
        if (member.payoutStatus !== "ready" || !complete) {
            throw new ChitError("The enrollment must be fully paid before it can be marked as redeemed.", 409);
        }
        const now = new Date().toISOString();
        return this.repo.markMemberRedeemed({
            ...member,
            payoutStatus: "redeemed",
            redeemedAt: now,
            redeemedBy: adminId,
            redemptionComment: comment.trim(),
            redemptionHistory: [
                ...(member.redemptionHistory ?? []),
                { action: "redeemed", at: now, by: adminId, comment: comment.trim() },
            ],
            updatedAt: now,
        }, member.version);
    }

    async revertRedeemed(chitId: string, membershipId: string, adminId: string, reason: string) {
        if (typeof reason !== "string" || !reason.trim() || reason.trim().length > 200) {
            throw new ChitError("Enter a reason for reverting redemption (up to 200 characters).", 400);
        }
        const member = await this.repo.getMember(chitId, membershipId);
        if (!member) throw new ChitError("Scheme membership not found.", 404);
        if (member.membershipStatus === "cancelled") {
            throw new ChitError("A cancelled enrollment cannot have its redemption reverted.", 409);
        }
        if (member.payoutStatus !== "redeemed" && !member.redeemedAt) {
            throw new ChitError("Only a redeemed enrollment can be reverted.", 409);
        }
        const complete = member.installments.every(
            (item) => item.status === "paid" && item.paidAmount >= item.amount
        );
        if (!complete) {
            throw new ChitError("The enrollment must remain fully paid to return it to ready for redemption.", 409);
        }
        const now = new Date().toISOString();
        const redemptionHistory = [...(member.redemptionHistory ?? [])];
        const latestRedemptionEvent = redemptionHistory[redemptionHistory.length - 1];
        if (
            latestRedemptionEvent?.action !== "redeemed" ||
            (member.redeemedAt && latestRedemptionEvent.at !== member.redeemedAt)
        ) {
            redemptionHistory.push({
                action: "redeemed",
                at: member.redeemedAt ?? member.updatedAt,
                by: member.redeemedBy ?? "Not recorded",
                comment: member.redemptionComment ?? "Legacy redemption record",
            });
        }
        return this.repo.revertMemberRedeemed({
            ...member,
            payoutStatus: "ready",
            redeemedAt: undefined,
            redeemedBy: undefined,
            redemptionComment: undefined,
            redemptionHistory: [
                ...redemptionHistory,
                { action: "reverted", at: now, by: adminId, reason: reason.trim() },
            ],
            updatedAt: now,
        }, member.version);
    }

    async deleteScheme(chitId: string) {
        if (!await this.repo.getScheme(chitId)) throw new ChitError("Scheme not found.", 404);
        const deleted = await this.repo.deleteSchemeIfNoMembers(chitId);
        if (!deleted) throw new ChitError("This scheme cannot be deleted because customers have joined it.", 409);
        return { success: true };
    }

    async recordPayment(
        chitId: string,
        userId: string,
        input: { dueDate: string; amount: number; note?: string; receivedDate?: string; paidIntoAccountId?: string },
        adminId: string
    ) {
        if (!isDate(input.dueDate)) throw new ChitError("A valid installment due date is required.", 400);
        if (!isDate(input.receivedDate ?? "")) throw new ChitError("A valid payment received date is required.", 400);
        if ((input.receivedDate ?? "") > todayInIndia()) throw new ChitError("Payment received date cannot be in the future.", 400);
        if (typeof input.paidIntoAccountId !== "string" || !input.paidIntoAccountId.trim()) throw new ChitError("Select an active payment account.", 400);
        if (!Number.isFinite(input.amount) || input.amount <= 0) {
            throw new ChitError("Payment amount must be greater than zero.", 400);
        }
        if (money(input.amount) <= 0) {
            throw new ChitError("Payment amount must be at least ₹0.01.", 400);
        }
        if (
            input.note !== undefined &&
            (typeof input.note !== "string" || input.note.length > 120)
        ) {
            throw new ChitError("Payment note must be a string of at most 120 characters.", 400);
        }
        const member = await this.repo.getMember(chitId, userId);
        if (!member) throw new ChitError("Scheme member not found.", 404);
        if (member.membershipStatus === "cancelled") throw new ChitError("Payments cannot be recorded for a cancelled enrollment.", 409);
        const config = await this.configRepo.getGlobalConfig();
        const account = (config?.paymentAccounts ?? []).find((item: any) => item.id === input.paidIntoAccountId && item.isActive !== false);
        if (!account) throw new ChitError("The selected payment account is no longer active. Refresh and choose an active account.", 409);
        const paidIntoAccount = account.name || account.bankName || account.upiId || account.accountNumber || account.id;
        const installmentIndex = member.installments.findIndex(
            (item) => item.dueDate === input.dueDate
        );
        if (installmentIndex < 0) throw new ChitError("Installment not found.", 404);

        const installment = member.installments[installmentIndex];
        const outstanding = money(installment.amount - installment.paidAmount);
        if (installment.status === "paid") throw new ChitError("This month's installment already has a payment record.", 409);
        if (input.dueDate.slice(0, 7) > todayInIndia().slice(0, 7)) throw new ChitError("Only the current or an overdue installment can be recorded.", 409);
        if (money(input.amount) !== outstanding) throw new ChitError("Record the full installment amount in one payment.", 400);
        if (input.amount > outstanding) {
            throw new ChitError(`Payment cannot exceed the outstanding installment amount of ₹${outstanding}.`, 400);
        }
        if (member.installments.slice(0, installmentIndex).some((item) => item.status !== "paid")) {
            throw new ChitError("Record earlier installments before paying a later installment.", 409);
        }

        const now = new Date().toISOString();
        const paidAmount = money(installment.paidAmount + input.amount);
        const installments = member.installments.map((item, index) => index === installmentIndex
            ? {
                ...item,
                paidAmount,
                status: paidAmount >= item.amount ? "paid" as const : "partial" as const,
                paymentHistory: [...item.paymentHistory, {
                    paymentId: randomUUID(),
                    amount: money(input.amount),
                    receivedAt: now,
                    receivedDate: input.receivedDate,
                    receivedBy: adminId,
                    ...(input.paidIntoAccountId ? { paidIntoAccountId: input.paidIntoAccountId } : {}),
                    paidIntoAccount: String(paidIntoAccount),
                    ...(input.note?.trim() ? { note: input.note.trim() } : {}),
                }],
            }
            : item
        );
        const complete = installments.every(
            (item) => item.status === "paid" && item.paidAmount >= item.amount
        );
        const readyForPayoutAt = complete
            ? member.readyForPayoutAt ?? now
            : undefined;
        return this.repo.updateMemberPayments(
            {
                ...member,
                installments,
                totalPaid: money(member.totalPaid + input.amount),
                ...(complete ? { payoutStatus: "ready" as const, readyForPayoutAt } : { payoutStatus: undefined, readyForPayoutAt: undefined }),
                updatedAt: now,
            },
            member.version
        );
    }

    async editPayment(
        chitId: string,
        membershipId: string,
        input: { dueDate: string; paymentIndex: number; amount: number; receivedDate: string; paidIntoAccountId: string; note?: string },
        adminId: string
    ) {
        if (!isDate(input.dueDate) || !isDate(input.receivedDate)) {
            throw new ChitError("A valid installment and payment date are required.", 400);
        }
        if (input.receivedDate > todayInIndia()) throw new ChitError("Payment received date cannot be in the future.", 400);
        if (!Number.isInteger(input.paymentIndex) || input.paymentIndex < 0) {
            throw new ChitError("A valid payment record is required.", 400);
        }
        if (!Number.isFinite(input.amount) || money(input.amount) <= 0) {
            throw new ChitError("Payment amount must be at least ₹0.01.", 400);
        }
        if (typeof input.note !== "undefined" && (typeof input.note !== "string" || input.note.length > 120)) {
            throw new ChitError("Payment note must be a string of at most 120 characters.", 400);
        }
        if (typeof input.paidIntoAccountId !== "string" || !input.paidIntoAccountId.trim()) {
            throw new ChitError("Select an active payment account.", 400);
        }
        const member = await this.repo.getMember(chitId, membershipId);
        if (!member) throw new ChitError("Scheme membership not found.", 404);
        if (member.membershipStatus === "cancelled") throw new ChitError("Payments cannot be edited for a cancelled enrollment.", 409);
        if (member.payoutStatus === "redeemed" || member.redeemedAt) {
            throw new ChitError("Payments cannot be edited after an enrollment is redeemed.", 409);
        }
        const config = await this.configRepo.getGlobalConfig();
        const account = (config?.paymentAccounts ?? []).find((item: any) => item.id === input.paidIntoAccountId && item.isActive !== false);
        if (!account) throw new ChitError("The selected payment account is no longer active. Refresh and choose an active account.", 409);
        const paidIntoAccount = String(account.name || account.bankName || account.upiId || account.accountNumber || account.id);
        const installmentIndex = member.installments.findIndex((item) => item.dueDate === input.dueDate);
        if (installmentIndex < 0) throw new ChitError("Installment not found.", 404);
        const installment = member.installments[installmentIndex];
        const payment = installment.paymentHistory[input.paymentIndex];
        if (!payment) throw new ChitError("Payment record not found. Refresh and try again.", 404);
        const otherPayments = installment.paymentHistory.reduce(
            (total, item, index) => total + (index === input.paymentIndex ? 0 : item.amount),
            0
        );
        const maximumAmount = money(installment.amount - otherPayments);
        if (money(input.amount) > maximumAmount) {
            throw new ChitError(`Payment cannot exceed the remaining installment amount of ₹${maximumAmount}.`, 400);
        }
        const previous = {
            amount: payment.amount,
            ...(payment.receivedDate ? { receivedDate: payment.receivedDate } : {}),
            ...(payment.paidIntoAccountId ? { paidIntoAccountId: payment.paidIntoAccountId } : {}),
            ...(payment.paidIntoAccount ? { paidIntoAccount: payment.paidIntoAccount } : {}),
            ...(payment.note ? { note: payment.note } : {}),
        };
        const updated = {
            amount: money(input.amount),
            receivedDate: input.receivedDate,
            paidIntoAccountId: input.paidIntoAccountId,
            paidIntoAccount,
            ...(input.note?.trim() ? { note: input.note.trim() } : {}),
        };
        const now = new Date().toISOString();
        const paymentHistory = installment.paymentHistory.map((item, index) => {
            if (index !== input.paymentIndex) return item;
            const paymentWithoutNote = { ...item };
            delete paymentWithoutNote.note;
            return {
                ...paymentWithoutNote,
                ...updated,
                editHistory: [...(item.editHistory ?? []), {
                    editedAt: now,
                    editedBy: adminId,
                    previous,
                    updated,
                }],
            };
        });
        const installments = member.installments.map((item, index) => {
            if (index !== installmentIndex) return item;
            const paidAmount = money(paymentHistory.reduce((total, entry) => total + entry.amount, 0));
            return {
                ...item,
                paymentHistory,
                paidAmount,
                status: paidAmount >= item.amount ? "paid" as const : "partial" as const,
            };
        });
        const complete = installments.every(
            (item) => item.status === "paid" && item.paidAmount >= item.amount
        );
        return this.repo.updateMemberPayments({
            ...member,
            installments,
            totalPaid: money(installments.reduce((total, item) => total + item.paidAmount, 0)),
            ...(complete ? {
                payoutStatus: "ready" as const,
                readyForPayoutAt: member.readyForPayoutAt ?? now,
            } : {
                payoutStatus: undefined,
                readyForPayoutAt: undefined,
            }),
            updatedAt: now,
        }, member.version);
    }

    async sendScheduledReminders() {
        const today = todayInIndia();
        if (today.slice(-2) !== "03") return [];
        const reminderMonth = today.slice(0, 7);
        const schemes = await this.repo.listSchemes();
        const results: { chitId: string; notified: number }[] = [];

        for (const scheme of schemes) {
            if (scheme.startDate.slice(0, 7) > reminderMonth || scheme.endDate.slice(0, 7) < reminderMonth) continue;
            const members = await this.repo.listMembers(scheme.chitId);
            let notified = 0;
            for (const member of members) {
                if (member.membershipStatus === "cancelled") continue;
                if (member.reminderSentMonth === reminderMonth) continue;
                const installment = member.installments.find((item) => item.dueDate.slice(0, 7) === reminderMonth && item.dueDate.endsWith("-05"));
                if (!installment || installment.status === "paid") continue;
                const outstanding = money(installment.amount - installment.paidAmount);
                if (outstanding <= 0) continue;
                const sent = await this.notificationService.send({
                    email: member.email,
                    phone: member.phone,
                    subject: `Payment reminder: ${scheme.name}`,
                    message:
                        `Reminder for ${scheme.name}: ₹${outstanding.toFixed(2)} remains ` +
                        `in your chit scheme. Please contact us to make your payment.`,
                    disableSms: true,
                    chitReminder: {
                        dueDate: new Intl.DateTimeFormat("en-US", {
                            month: "short",
                            day: "numeric",
                            year: "numeric",
                            timeZone: "UTC",
                        }).format(new Date(`${installment.dueDate}T00:00:00.000Z`)),
                    },
                });
                if (!sent.emailSent && !sent.smsSent && !sent.whatsAppSent) {
                    continue;
                }
                await this.repo.markMemberReminderSent(
                    scheme.chitId,
                    member.recordId,
                    reminderMonth,
                    new Date().toISOString()
                );
                notified += 1;
            }
            results.push({ chitId: scheme.chitId, notified });
        }
        return results;
    }
}
