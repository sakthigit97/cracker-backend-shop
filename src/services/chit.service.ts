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

function wasPaidOnTime(installment: ChitInstallment) {
    const paymentDates = installment.paymentHistory
        .map((payment) => payment.receivedDate ?? payment.receivedAt.slice(0, 10))
        .sort();
    const receivedDate = paymentDates[paymentDates.length - 1];
    return installment.status === "paid" && Boolean(receivedDate) && receivedDate! <= installment.dueDate;
}

function finalDiscountIsEarned(member: ChitMember, receivedDate?: string) {
    const lastIndex = member.installments.length - 1;
    return Boolean(
        (member.discountAmount ?? 0) > 0 &&
        member.installments.slice(0, lastIndex).every(wasPaidOnTime) &&
        (!receivedDate || receivedDate <= member.installments[lastIndex]?.dueDate)
    );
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
        return (await this.repo.listSchemesWithMemberCounts())
            .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    }

    async joinScheme(chitId: string, userId: string, quantity = 1, perkId?: string) {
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

        const configuredPerks = scheme.perks;
        let selectedPerk: ChitPerk | undefined;
        let discountPerUnit = 0;
        let payablePerUnit = scheme.payableAmount;
        if (configuredPerks) {
            if (configuredPerks.length === 1) {
                selectedPerk = configuredPerks[0];
            } else if (configuredPerks.length > 1) {
                selectedPerk = configuredPerks.find((perk) => perk.id === perkId);
                if (!selectedPerk) throw new ChitError("Choose one scheme perk before joining.", 400);
            }
            if (perkId && (!selectedPerk || selectedPerk.id !== perkId)) throw new ChitError("The selected scheme perk is not available.", 400);
            if (selectedPerk?.kind === "discount") {
                const discount = selectedPerk.discountType === "percentage"
                    ? scheme.packageAmount * Number(selectedPerk.discountValue ?? 0) / 100
                    : Number(selectedPerk.discountValue ?? 0);
                discountPerUnit = money(discount);
                payablePerUnit = money(scheme.packageAmount);
            } else {
                payablePerUnit = scheme.packageAmount;
            }
        } else if (perkId) {
            throw new ChitError("This scheme does not have selectable perks.", 400);
        }
        const totalPayable = money(payablePerUnit * quantity);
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
            ...(selectedPerk ? { selectedPerkId: selectedPerk.id, selectedPerkLabel: selectedPerk.label } : {}),
            ...(discountPerUnit > 0 ? { discountAmount: money(discountPerUnit * quantity) } : {}),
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
        perkId?: string
    ) {
        const member = await this.repo.getMember(chitId, membershipId);
        if (!member) throw new ChitError("Scheme membership not found.", 404);
        if (!isAdmin && member.userId !== actorId) throw new ChitError("Forbidden.", 403);
        if (!this.hasNoPayments(member)) throw new ChitError("A membership cannot be changed after its first payment.", 409);
        if (!Number.isSafeInteger(quantity) || quantity < 1) throw new ChitError("Quantity must be a positive whole number.", 400);
        const scheme = await this.repo.getScheme(chitId);
        if (!scheme) throw new ChitError("Scheme not found.", 404);
        const configuredPerks = scheme.perks ?? [];
        let selectedPerk: ChitPerk | undefined;
        if (configuredPerks.length === 1) selectedPerk = configuredPerks[0];
        else if (configuredPerks.length > 1) {
            selectedPerk = configuredPerks.find((perk) => perk.id === perkId);
            if (!selectedPerk) throw new ChitError("Choose one scheme perk before saving.", 400);
        }
        if (perkId && (!selectedPerk || selectedPerk.id !== perkId)) throw new ChitError("The selected scheme perk is not available.", 400);
        const discountPerUnit = selectedPerk?.kind === "discount"
            ? money(selectedPerk.discountType === "percentage"
                ? scheme.packageAmount * Number(selectedPerk.discountValue ?? 0) / 100
                : Number(selectedPerk.discountValue ?? 0))
            : 0;
        const payableAmount = money(scheme.packageAmount * quantity);
        const membershipScheme = {
            ...scheme,
            payableAmount,
            monthlyAmount: Math.floor((payableAmount / (scheme.tenureMonths ?? 1) + Number.EPSILON) * 100) / 100,
        };
        return this.repo.updateMemberBeforePayment({
            ...member,
            quantity,
            ...(selectedPerk ? { selectedPerkId: selectedPerk.id, selectedPerkLabel: selectedPerk.label } : { selectedPerkId: undefined, selectedPerkLabel: undefined }),
            ...(discountPerUnit > 0 ? { discountAmount: money(discountPerUnit * quantity) } : { discountAmount: undefined }),
            payableAmount,
            installments: installmentsFor(membershipScheme),
            updatedAt: new Date().toISOString(),
        }, member.version);
    }

    async cancelMembership(chitId: string, membershipId: string, actorId: string, isAdmin: boolean) {
        const member = await this.repo.getMember(chitId, membershipId);
        if (!member) throw new ChitError("Scheme membership not found.", 404);
        if (!isAdmin && member.userId !== actorId) throw new ChitError("Forbidden.", 403);
        if (!this.hasNoPayments(member)) throw new ChitError("A membership cannot be cancelled after its first payment.", 409);
        await this.repo.cancelMemberBeforePayment(member);
        return { success: true };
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
        const config = await this.configRepo.getGlobalConfig();
        const account = (config?.paymentAccounts ?? []).find((item: any) => item.id === input.paidIntoAccountId && item.isActive !== false);
        if (!account) throw new ChitError("The selected payment account is no longer active. Refresh and choose an active account.", 409);
        const paidIntoAccount = account.name || account.bankName || account.upiId || account.accountNumber || account.id;
        const installmentIndex = member.installments.findIndex(
            (item) => item.dueDate === input.dueDate
        );
        if (installmentIndex < 0) throw new ChitError("Installment not found.", 404);

        const installment = member.installments[installmentIndex];
        const discountEarned = installmentIndex === member.installments.length - 1 && finalDiscountIsEarned(member, input.receivedDate);
        const discountApplied = discountEarned ? money(member.discountAmount ?? 0) : 0;
        const outstanding = money(installment.amount - installment.paidAmount - (installment.discountApplied ?? 0) - discountApplied);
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
        const totalDiscountApplied = money((installment.discountApplied ?? 0) + discountApplied);
        const installments = member.installments.map((item, index) => index === installmentIndex
            ? {
                ...item,
                paidAmount,
                ...(totalDiscountApplied ? { discountApplied: totalDiscountApplied } : {}),
                status: paidAmount + totalDiscountApplied >= item.amount ? "paid" as const : "partial" as const,
                paymentHistory: [...item.paymentHistory, {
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
            (item) => item.status === "paid" && item.paidAmount + (item.discountApplied ?? 0) >= item.amount
        );
        const scheme = complete
            ? await this.repo.getScheme(chitId)
            : null;
        if (complete && !scheme) {
            throw new ChitError("Scheme not found.", 404);
        }
        const payoutAmount = scheme ? scheme.packageAmount * (member.quantity ?? 1) : undefined;
        return this.repo.updateMemberPayments(
            {
                ...member,
                installments,
                totalPaid: money(member.totalPaid + input.amount),
                ...(discountApplied ? { payableAmount: money(member.payableAmount - discountApplied) } : {}),
                updatedAt: now,
            },
            member.version,
            payoutAmount
        );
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
                if (member.reminderSentMonth === reminderMonth) continue;
                const installment = member.installments.find((item) => item.dueDate.slice(0, 7) === reminderMonth && item.dueDate.endsWith("-05"));
                if (!installment || installment.status === "paid") continue;
                const isFinalInstallment = member.installments[member.installments.length - 1]?.dueDate === installment.dueDate;
                const expectedDiscount = isFinalInstallment && finalDiscountIsEarned(member)
                    ? Number(member.discountAmount ?? 0)
                    : 0;
                const outstanding = money(installment.amount - installment.paidAmount - (installment.discountApplied ?? 0) - expectedDiscount);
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
                        dueMonth: new Intl.DateTimeFormat("en-IN", { month: "long", year: "numeric", timeZone: "UTC" })
                            .format(new Date(`${installment.dueDate}T00:00:00.000Z`)),
                        amount: `₹${outstanding.toFixed(2)}`,
                        dueDate: `${installment.dueDate.slice(8, 10)}-${installment.dueDate.slice(5, 7)}-${installment.dueDate.slice(0, 4)}`,
                    },
                });
                if (!sent.emailSent && !sent.smsSent && !sent.whatsAppSent) {
                    continue;
                }
                await this.repo.markMemberReminderSent(
                    scheme.chitId,
                    member.membershipId ?? member.recordId,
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
