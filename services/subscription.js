const { userDBService } = require('./db');
const { sender } = require('./sender');
const { stripe, invoiceSubscriptionId } = require('./stripe');
const messages = require('../scripts/messages');

const CHANNEL_ID = process.env.CHANNEL_ID;
const ACCESS_PERIOD_MS = 30 * 24 * 60 * 60 * 1000;

class SubscriptionService {
    async applyCheckoutPayment({ chat_id, checkoutSessionId, stripeCustomerId }) {
        const chatId = String(chat_id);
        if (!await userDBService.get({ chat_id: chatId })) {
            await userDBService.update({ chat_id: chatId }, { $setOnInsert: { lang: 'ru' } }, 'after', true);
        }

        const expiresAt = { $ifNull: ['$subscriptionExpiresAt', null] };
        const hasUnlimitedAccess = {
            $and: [{ $eq: ['$subscriptionStatus', 'active'] }, { $eq: [expiresAt, null] }]
        };
        const periodStart = {
            $cond: [
                { $in: ['$subscriptionStatus', ['active', 'past_due']] },
                { $max: [expiresAt, '$$NOW'] },
                '$$NOW'
            ]
        };
        const update = {
            subscriptionStatus: 'active',
            subscriptionExpiresAt: { $cond: [hasUnlimitedAccess, null, { $add: [periodStart, ACCESS_PERIOD_MS] }] },
            lastReminderDays: null,
            isActive: true,
            paidCheckoutSessionIds: {
                $concatArrays: [{ $ifNull: ['$paidCheckoutSessionIds', []] }, [{ $literal: checkoutSessionId }]]
            }
        };
        if (stripeCustomerId) {
            update.stripeCustomerId = {
                $cond: [{ $ifNull: ['$stripeSubscriptionId', false] }, '$stripeCustomerId', { $literal: stripeCustomerId }]
            };
        }

        // Срок и идентификатор платежа записываются атомарно, включая повторную доставку вебхука.
        const user = await userDBService.update({
            chat_id: chatId,
            paidCheckoutSessionIds: { $ne: checkoutSessionId }
        }, [{ $set: update }], 'after');

        if (user) await this.notifyActivation(user);
    }

    async attachRecurringSubscription({ id, client_reference_id, subscription, customer }) {
        await userDBService.update({
            chat_id: client_reference_id,
            stripeRecurringCheckoutId: id,
            stripeSubscriptionId: { $ne: subscription }
        }, {
            stripeSubscriptionId: subscription,
            stripeCustomerId: customer,
            stripeRecurringPaidThrough: null,
            stripeFailedInvoiceId: null
        });
    }

    async applyPaidInvoice(invoice) {
        const subscriptionId = invoiceSubscriptionId(invoice);
        if (!subscriptionId || invoice.status !== 'paid' || !(invoice.amount_paid > 0)) return;
        const user = await userDBService.get({ stripeSubscriptionId: subscriptionId, stripeRecurringCheckoutId: { $ne: null } });
        if (!user) return;

        const lines = invoice.lines;
        const items = lines?.has_more ? stripe.invoices.listLineItems(invoice.id, { limit: 100 }) : (lines?.data || []);
        let end = 0;
        for await (const line of items) {
            const details = line.parent?.subscription_item_details;
            if (details ? !details.proration : line.type === 'subscription' && !line.proration) {
                end = Math.max(end, line.period.end);
            }
        }
        if (end) await this.applyRecurringPayment(subscriptionId, new Date(end * 1000));
    }

    async applyRecurringPayment(subscriptionId, paidThrough) {
        if (paidThrough <= new Date()) return;

        const expiresAt = { $ifNull: ['$subscriptionExpiresAt', null] };
        const user = await userDBService.update({
            stripeSubscriptionId: subscriptionId,
            $or: [{ stripeRecurringPaidThrough: null }, { stripeRecurringPaidThrough: { $lt: paidThrough } }]
        }, [{ $set: {
            subscriptionStatus: 'active',
            subscriptionExpiresAt: {
                $cond: [
                    { $and: [{ $eq: ['$subscriptionStatus', 'active'] }, { $eq: [expiresAt, null] }] },
                    null,
                    { $max: [expiresAt, paidThrough] }
                ]
            },
            stripeRecurringPaidThrough: paidThrough,
            stripeFailedInvoiceId: null,
            lastReminderDays: null,
            isActive: true
        } }], 'after');

        if (user) await this.notifyActivation(user);
    }

    async notifyFailedRecurringPayment(subscriptionId, invoiceId) {
        const user = await userDBService.update({
            stripeSubscriptionId: subscriptionId,
            stripeFailedInvoiceId: { $ne: invoiceId }
        }, { stripeFailedInvoiceId: invoiceId }, 'after');

        if (user) sender.enqueue({
            chat_id: user.chat_id,
            message: messages.recurringPaymentFailed(user.lang || 'ru')
        });
    }

    /**
     * Активация или продление подписки пользователю (вызывается из вебхука Stripe)
     */
    async activateSubscription({ chat_id, stripeCustomerId, stripeSubscriptionId, expiresAt }) {
        let user = await userDBService.get({ chat_id: String(chat_id) });
        if (!user) {
            user = await userDBService.create({
                chat_id: String(chat_id),
                lang: 'ru'
            });
        }

        const newExpiresAt = expiresAt ? new Date(expiresAt) : new Date(Date.now() + ACCESS_PERIOD_MS);

        const updateData = {
            subscriptionStatus: 'active',
            subscriptionExpiresAt: newExpiresAt,
            lastReminderDays: null,
            isActive: true
        };

        if (stripeCustomerId) updateData.stripeCustomerId = stripeCustomerId;
        if (stripeSubscriptionId) updateData.stripeSubscriptionId = stripeSubscriptionId;

        user = await userDBService.update({
            _id: user._id,
            stripeRecurringCheckoutId: null,
            'paidCheckoutSessionIds.0': { $exists: false }
        }, updateData, 'after');

        if (user) await this.notifyActivation(user);
    }

    async notifyActivation(user) {
        const { chat_id, subscriptionExpiresAt } = user;

        // Разбанить в канале на случай, если пользователь был исключен ранее
        if (CHANNEL_ID) {
            await sender.unbanUser(CHANNEL_ID, chat_id);
        }

        // Генерируем персональную инвайт-ссылку с запросом на вступление (join request)
        let inviteLink = null;
        if (CHANNEL_ID) {
            try {
                const res = await sender.bot.telegram.callApi('createChatInviteLink', {
                    chat_id: CHANNEL_ID,
                    creates_join_request: true,
                    name: `Sub: ${user.username || chat_id}`
                });
                inviteLink = res.invite_link;
            } catch (err) {
                console.error('[activateSubscription] Error creating invite link:', err.message);
            }
        }

        // Отправляем уведомление об успешной оплате и ссылку на канал
        const msg = messages.subscriptionActivated(user.lang || 'ru', subscriptionExpiresAt, inviteLink);
        sender.enqueue({
            chat_id: String(chat_id),
            message: msg
        });

        console.log(`[SubscriptionService] Activated subscription for ${chat_id} until ${subscriptionExpiresAt}`);
    }

    /**
     * Кик пользователя из канала при неоплате / истечении срока
     */
    async kickUser(user) {
        if (!CHANNEL_ID) {
            console.warn('[SubscriptionService] CHANNEL_ID is not configured, skipping kick');
            return false;
        }

        try {
            const currentAccess = {
                _id: user._id,
                subscriptionStatus: user.subscriptionStatus,
                subscriptionExpiresAt: user.subscriptionExpiresAt
            };
            if (!await userDBService.get(currentAccess)) return false;

            // Чтобы кикнуть (а не оставить в вечном бане), делаем ban + unban
            if (!await sender.banUser(CHANNEL_ID, user.chat_id)) return false;
            await sender.unbanUser(CHANNEL_ID, user.chat_id);

            const expired = await userDBService.update(currentAccess, {
                subscriptionStatus: 'expired',
                joinedChannel: false
            });
            if (!expired) {
                // Оплата могла поступить, пока Telegram исключал пользователя.
                const renewed = await userDBService.get({ _id: user._id, subscriptionStatus: 'active' });
                if (renewed) await this.notifyActivation(renewed);
                return false;
            }

            const msg = messages.subscriptionExpired(user.lang || 'ru', Boolean(user.stripeSubscriptionId));
            sender.enqueue({
                chat_id: user.chat_id,
                message: msg
            });

            console.log(`[SubscriptionService] Kicked user ${user.chat_id} due to expired subscription`);
            return true;
        } catch (err) {
            console.error(`[SubscriptionService] Error kicking user ${user.chat_id}:`, err.message);
            return false;
        }
    }

    /**
     * Отправка напоминания о скором завершении подписки
     */
    async sendReminder(user, daysLeft) {
        const access = await userDBService.update({
            _id: user._id,
            subscriptionStatus: 'active',
            subscriptionExpiresAt: user.subscriptionExpiresAt,
            lastReminderDays: { $ne: daysLeft }
        }, {
            lastReminderDays: daysLeft
        });
        if (!access) return;

        const msg = messages.subscriptionExpiringReminder(
            user.lang || 'ru', daysLeft, user.subscriptionExpiresAt, Boolean(user.stripeSubscriptionId)
        );
        sender.enqueue({
            chat_id: user.chat_id,
            message: msg
        });

        console.log(`[SubscriptionService] Sent ${daysLeft}-day reminder to ${user.chat_id}`);
    }

    /**
     * Ручная выдача доступа администратором
     * @param {Object} params
     * @param {string} params.chat_id
     * @param {string} params.duration 'month' | 'forever'
     * @returns {Promise<{ user: Object, expiresAt: Date|null, inviteLink: string|null }>}
     */
    async grantAccess({ chat_id, duration = 'month' }) {
        let user = await userDBService.get({ chat_id: String(chat_id) });
        if (!user) {
            user = await userDBService.create({
                chat_id: String(chat_id),
                lang: 'ru'
            });
        }

        let newExpiresAt = null;
        if (duration === 'month') {
            const baseDate = (user.subscriptionExpiresAt && new Date(user.subscriptionExpiresAt) > new Date())
                ? new Date(user.subscriptionExpiresAt)
                : new Date();
            newExpiresAt = new Date(baseDate.getTime() + ACCESS_PERIOD_MS);
        } else {
            newExpiresAt = null;
        }

        const updateData = {
            subscriptionStatus: 'active',
            subscriptionExpiresAt: newExpiresAt,
            lastReminderDays: null,
            isActive: true
        };

        user = await userDBService.update({ chat_id: String(chat_id) }, updateData, 'after');

        if (CHANNEL_ID) {
            await sender.unbanUser(CHANNEL_ID, chat_id);
        }

        let inviteLink = null;
        if (CHANNEL_ID) {
            try {
                const res = await sender.bot.telegram.callApi('createChatInviteLink', {
                    chat_id: CHANNEL_ID,
                    creates_join_request: true,
                    name: `Manual: ${user.username || chat_id}`
                });
                inviteLink = res.invite_link;
            } catch (err) {
                console.error('[grantAccess] Error creating invite link:', err.message);
            }
        }

        try {
            const msg = messages.subscriptionGranted(user.lang || 'ru', newExpiresAt, inviteLink);
            sender.enqueue({
                chat_id: String(chat_id),
                message: msg
            });
        } catch (e) {
            console.error('[grantAccess] Error enqueuing message:', e.message);
        }

        console.log(`[SubscriptionService] Admin granted ${duration} access to ${chat_id} (expires: ${newExpiresAt ? newExpiresAt.toISOString() : 'forever'})`);

        return {
            user,
            expiresAt: newExpiresAt,
            inviteLink
        };
    }

    /**
     * Ручной отзыв доступа администратором
     */
    async revokeAccess({ chat_id }) {
        const user = await userDBService.get({ chat_id: String(chat_id) });
        if (!user) return null;

        return this.kickUser(user);
    }
}

const subscriptionService = new SubscriptionService();

module.exports = {
    subscriptionService
};

