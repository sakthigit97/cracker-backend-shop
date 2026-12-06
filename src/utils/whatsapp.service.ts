const MSG91_WHATSAPP_URL = "https://control.msg91.com/api/v5/whatsapp/whatsapp-outbound-message/bulk";
const CHIT_WHATSAPP_CONTACTS = ["9994252823", "9952500607"] as const;

function recipientNumber(phone: string) {
    const digits = phone.replace(/\D/g, "");
    if (digits.length === 10) return `91${digits}`;
    if (digits.length === 12 && digits.startsWith("91")) return digits;
    throw new Error("The member phone number must be a valid Indian mobile number for WhatsApp reminders.");
}

export class WhatsAppService {
    async sendChitReminder(input: { to: string; dueDate: string }) {
        const authKey = process.env.MSG91_AUTH_KEY;
        const integratedNumber = process.env.MSG91_WHATSAPP_NUMBER;
        const templateName = process.env.MSG91_CHIT_REMINDER_TEMPLATE;
        const languageCode = process.env.MSG91_WHATSAPP_LANGUAGE || "en";
        if (!authKey || !integratedNumber || !templateName) {
            throw new Error("MSG91 WhatsApp reminder settings are incomplete. Configure the auth key, sender number, and template name.");
        }
        const response = await fetch(MSG91_WHATSAPP_URL, {
            method: "POST",
            headers: { accept: "application/json", authkey: authKey, "content-type": "application/json" },
            body: JSON.stringify({
                integrated_number: integratedNumber,
                content_type: "template",
                payload: {
                    type: "template",
                    template: {
                        name: templateName,
                        language: { code: languageCode, policy: "deterministic" },
                        to_and_components: [{
                            to: [recipientNumber(input.to)],
                            components: {
                                body_1: { type: "text", value: input.dueDate },
                                body_2: { type: "text", value: CHIT_WHATSAPP_CONTACTS[0] },
                                body_3: { type: "text", value: CHIT_WHATSAPP_CONTACTS[1] },
                            },
                        }],
                    },
                },
            }),
        });
        const body = await response.json().catch(() => null) as { status?: string; hasError?: boolean; errors?: unknown; message?: string } | null;
        if (!response.ok || body?.hasError === true || body?.status === "error") {
            const detail = body?.message || JSON.stringify(body?.errors ?? "");
            throw new Error(`MSG91 WhatsApp reminder failed (${response.status}): ${detail || response.statusText}`);
        }
        return body;
    }
}
