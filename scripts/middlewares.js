const moment = require('moment');
const messages = require('./messages');
const { notifyMissingChannelMembers } = require('./channelAdmin');

const { sender } = require('../services/sender');
const { userDBService } = require('../services/db');
const { stripeService } = require('../services/stripe');
const { subscriptionService } = require('../services/subscription');

const ADMINS = process.env.ADMINS ? process.env.ADMINS.split(',') : [];

const LANGUAGES = /^(ru|en|pl)$/;
const PAYMENT_ACTIONS = new Set(['sub_pay', 'sub_one_time', 'sub_recurring', 'sub_checkout_payment', 'sub_checkout_subscription', 'sub_manage']);

async function paymentScreen(user, action = 'sub_pay', messageId = null) {
    if (action === 'sub_checkout_subscription') {
        const result = await stripeService.startRecurringCheckout(user);
        return result.billing
            ? messages.billingLink(user.lang, result.billing, messageId)
            : messages.checkoutLink(user.lang, result.url, true, messageId);
    }

    const billing = await stripeService.getRenewalLink(user, action === 'sub_manage');
    if (billing) return messages.billingLink(user.lang, billing, action === 'sub_manage' ? null : messageId);
    if (action === 'sub_manage') return null;

    if (action === 'sub_checkout_payment') {
        const session = await stripeService.createCheckoutSession(user);
        return messages.checkoutLink(user.lang, session.url, false, messageId);
    }

    return messages.paymentOptions(user.lang, action === 'sub_recurring', messageId);
}

const start = async (ctx, next) => {
    const { message } = ctx.update.callback_query || ctx.update;

    if (message) {
        try {
            ctx.state.user = await userDBService.get({ chat_id: String(ctx.from.id) });

            if (message.chat.type === 'private') {
                const lang = (LANGUAGES.test(ctx.from.language_code)) ?
                    ctx.from.language_code : 'ru';
                const username = ctx.chat.username || ctx.from.username || ctx.from.first_name;

                if (!ctx.state.user) {
                    const user = {
                        chat_id: String(ctx.from.id),
                        username,
                        lang
                    };

                    ctx.state.user = await userDBService.create(user);
                }

                await ctx.i18n.locale(ctx.state.user.lang || lang);

                if (ctx.state.user.username !== username) {
                    ctx.state.user = await userDBService.update({ chat_id: String(ctx.from.id) }, {
                        isActive: true,
                        username
                    }, 'after');
                }
            }
        } catch (error) {
            console.error('[Middleware start error]:', error);
        }
    }

    return next();
};

const commands = async (ctx, next) => {
    const { message } = ctx.update;
    const { user } = ctx.state;

    if (message && message.text) {
        const { text } = message;
        const match = text.split(' ');
        const chat_id = message.chat.id;
        let response_message = null;

        if (message.chat.type === 'private') {
            if (match[0] === '/start') {
                response_message = messages.start(user.lang, user);
                await ctx.scene.leave();
            } else if (match[0] === '/lang' || match[0] === '/language') {
                response_message = messages.chooseLanguage(user.lang);
            } else if (match[0] === '/status') {
                response_message = messages.subscriptionStatus(user.lang, user);
            } else if (match[0] === '/subscribe' || match[0] === '/pay') {
                try {
                    response_message = await paymentScreen(user);
                } catch (e) {
                    await ctx.reply(`Помилка формування посилання: ${e.message}`);
                }
            }

            if (text === ctx.i18n.t('cancel_button')) {
                response_message = messages.start(user.lang, user);
                await ctx.replyWithHTML('👍', {
                    reply_markup: {
                        remove_keyboard: true
                    }
                });
                await ctx.scene.leave();
            }

            if (user && (user.isAdmin || ADMINS.includes(String(user.chat_id)))) {
                const cmd = match[0].toLowerCase();

                if (cmd === '/notify_channel' && text.trim().toLowerCase() === cmd) {
                    await notifyMissingChannelMembers(ctx);
                } else if (cmd === '/admin') {
                    if (!match[1]) {
                        await ctx.reply('Використання: /admin <chat_id|username>');
                    } else {
                        const targetParam = match[1].replace(/^@/, '');
                        const check = await userDBService.get({
                            $or: [
                                { chat_id: targetParam },
                                { username: new RegExp(`^${targetParam.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') }
                            ]
                        });

                        if (check) {
                            check.isAdmin = (user.chat_id === check.chat_id) ?
                                true : !check.isAdmin;

                            await userDBService.update({ chat_id: check.chat_id }, check);
                            await ctx.reply(`Статус адміністратора для ${check.username || check.chat_id}: ${check.isAdmin ? '✅' : '❌'}`);
                        } else {
                            await ctx.reply(`Користувача ${targetParam} не знайдено.`);
                        }
                    }
                } else if (['/grant', '/give', '/access'].includes(cmd)) {
                    const reply = message.reply_to_message;
                    const replyUser = reply && (reply.forward_from || reply.from);

                    const MONTH_VARIANTS = ['month', 'm', '1m', '30', '30d', 'месяц', 'місяць', '1місяць', '1месяц'];
                    const FOREVER_VARIANTS = ['forever', 'inf', 'infinity', 'perm', 'permanent', 'навсегда', 'назавжди', 'вечно', 'вічність'];

                    let targetIdentifier = null;
                    let durationArg = null;

                    if (match[1]) {
                        const arg1Lower = match[1].toLowerCase();
                        if (replyUser && (MONTH_VARIANTS.includes(arg1Lower) || FOREVER_VARIANTS.includes(arg1Lower))) {
                            targetIdentifier = String(replyUser.id);
                            durationArg = arg1Lower;
                        } else {
                            targetIdentifier = match[1];
                            if (match[2]) {
                                durationArg = match[2].toLowerCase();
                            }
                        }
                    } else if (replyUser) {
                        targetIdentifier = String(replyUser.id);
                    }

                    if (!targetIdentifier) {
                        await ctx.replyWithHTML(
                            `📖 <b>Команда выдачи доступа:</b>\n` +
                            `<code>/grant &lt;@username|id&gt; &lt;month|forever&gt;</code>\n\n` +
                            `<b>Варианты срока:</b>\n` +
                            `• <code>month</code> (или <i>месяц, місяць, 30</i>) — на 1 месяц (30 дней)\n` +
                            `• <code>forever</code> (или <i>навсегда, назавжди</i>) — навсегда\n\n` +
                            `<b>Примеры:</b>\n` +
                            `• <code>/grant @username month</code>\n` +
                            `• <code>/grant @username forever</code>\n` +
                            `• <code>/grant 123456789 forever</code>\n` +
                            `• <code>/grant @username</code> — выбрать срок кнопками\n\n` +
                            `<i>Также работают: /give, /access</i>\n` +
                            `<i>Для отзыва доступа: /revoke &lt;@username|id&gt;</i>`
                        );
                        return next();
                    }

                    const cleanTarget = targetIdentifier.replace(/^@/, '').trim();
                    let targetUser = await userDBService.get({
                        $or: [
                            { chat_id: cleanTarget },
                            { username: new RegExp(`^${cleanTarget.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') }
                        ]
                    });

                    if (!targetUser && /^\d+$/.test(cleanTarget)) {
                        targetUser = await userDBService.create({
                            chat_id: cleanTarget,
                            username: replyUser && String(replyUser.id) === cleanTarget ? (replyUser.username || null) : null,
                            lang: 'ru'
                        });
                    }

                    if (!targetUser) {
                        await ctx.replyWithHTML(
                            `❌ Пользователь <b>@${cleanTarget}</b> не найден в базе данных.\n` +
                            `Пользователь должен хотя бы один раз запустить бота (нажать /start).`
                        );
                        return next();
                    }

                    let resolvedDuration = null;
                    if (durationArg) {
                        if (MONTH_VARIANTS.includes(durationArg)) {
                            resolvedDuration = 'month';
                        } else if (FOREVER_VARIANTS.includes(durationArg)) {
                            resolvedDuration = 'forever';
                        } else {
                            await ctx.replyWithHTML(
                                `❌ Неизвестный срок: <code>${durationArg}</code>.\n` +
                                `Используйте: <code>month</code> (на месяц) или <code>forever</code> (навсегда).`
                            );
                            return next();
                        }
                    }

                    if (resolvedDuration) {
                        const result = await subscriptionService.grantAccess({
                            chat_id: targetUser.chat_id,
                            duration: resolvedDuration
                        });

                        const durationText = resolvedDuration === 'forever'
                            ? '♾ Навсегда'
                            : `🗓 1 месяц (до ${moment(result.expiresAt).format('DD.MM.YYYY HH:mm')})`;

                        await ctx.replyWithHTML(
                            `✅ <b>Доступ успешно выдан!</b>\n\n` +
                            `👤 Пользователь: ${result.user.username ? '@' + result.user.username : result.user.chat_id} (<code>${result.user.chat_id}</code>)\n` +
                            `⏳ Срок: <b>${durationText}</b>` +
                            (result.inviteLink ? `\n\n🔗 <b>Ссылка-приглашение:</b>\n${result.inviteLink}\n\n<i>(Пользователю также отправлено уведомление в боте)</i>` : '')
                        );
                    } else {
                        const keyboard = [
                            [
                                { text: '🗓 На 1 месяц (30 дней)', callback_data: `admin_grant:${targetUser.chat_id}:month` },
                                { text: '♾ Навсегда', callback_data: `admin_grant:${targetUser.chat_id}:forever` }
                            ],
                            [
                                { text: '❌ Отмена', callback_data: 'admin_grant_cancel' }
                            ]
                        ];
                        await ctx.replyWithHTML(
                            `👤 <b>Выдача доступа для:</b> ${targetUser.username ? '@' + targetUser.username : targetUser.chat_id} (<code>${targetUser.chat_id}</code>)\n` +
                            `Текущий статус: ${targetUser.subscriptionStatus === 'active' ? '✅ Активна' : '❌ Не активна'}\n\n` +
                            `Выберите срок доступа:`,
                            { reply_markup: { inline_keyboard: keyboard } }
                        );
                    }
                } else if (['/revoke', '/ungrant'].includes(cmd)) {
                    const reply = message.reply_to_message;
                    const replyUser = reply && (reply.forward_from || reply.from);
                    let targetIdentifier = match[1] || (replyUser && String(replyUser.id));

                    if (!targetIdentifier) {
                        await ctx.replyWithHTML(
                            `📖 <b>Отзыв доступа:</b>\n<code>/revoke &lt;@username|id&gt;</code>`
                        );
                        return next();
                    }

                    const cleanTarget = targetIdentifier.replace(/^@/, '').trim();
                    const targetUser = await userDBService.get({
                        $or: [
                            { chat_id: cleanTarget },
                            { username: new RegExp(`^${cleanTarget.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') }
                        ]
                    });

                    if (!targetUser) {
                        await ctx.replyWithHTML(`❌ Пользователь <b>${cleanTarget}</b> не найден в базе данных.`);
                        return next();
                    }

                    const revoked = await subscriptionService.revokeAccess({ chat_id: targetUser.chat_id });
                    if (revoked) {
                        await ctx.replyWithHTML(`🚫 Доступ для ${targetUser.username ? '@' + targetUser.username : targetUser.chat_id} отозван (пользователь исключен из канала).`);
                    } else {
                        await ctx.reply('Не удалось отозвать доступ. Проверьте права бота в канале и повторите команду.');
                    }
                }
            }
        }

        if (response_message) {
            sender.enqueue({
                chat_id,
                message: response_message
            });
        }
    }

    return next();
};

const cb = async (ctx, next) => {
    const { callback_query } = ctx.update;
    const { user } = ctx.state;

    if (callback_query) {
        const { message } = callback_query;
        const message_id = message.message_id;
        const chat_id = message.chat.id;
        const data = callback_query.data;

        let deleteMessage = false;
        let response_message = null;
        let answer = null;

        if (callback_query.message.chat.type === 'private') {
            if (data === 'cancel') {
                response_message = messages.start(user.lang, user, message_id);
                await ctx.scene.leave();
            } else if (data === 'choose_lang') {
                response_message = messages.chooseLanguage(user.lang, message_id);
            } else if (data.startsWith('set_lang_')) {
                const newLang = data.replace('set_lang_', '');
                if (['ru', 'en', 'pl'].includes(newLang)) {
                    user.lang = newLang;
                    await userDBService.update({ chat_id: String(user.chat_id) }, { lang: newLang });
                    await ctx.i18n.locale(newLang);
                    answer = ctx.i18n.t('language_changed');
                    response_message = messages.start(newLang, user, message_id);
                }
            } else if (data === 'sub_status') {
                response_message = messages.subscriptionStatus(user.lang, user, message_id);
            } else if (PAYMENT_ACTIONS.has(data)) {
                try {
                    response_message = await paymentScreen(user, data, message_id);
                    if (!response_message) answer = messages.text(user.lang, 'recurring_unavailable');
                } catch (e) {
                    answer = `Помилка Stripe: ${e.message}`;
                }
            } else if (data === 'admin_grant_cancel') {
                deleteMessage = true;
            } else if (data.startsWith('admin_grant:')) {
                const isAdmin = user && (user.isAdmin || ADMINS.includes(String(user.chat_id)));
                if (!isAdmin) {
                    answer = 'У вас немає прав адміністратора';
                } else {
                    const parts = data.split(':');
                    const targetChatId = parts[1];
                    const duration = parts[2];

                    const result = await subscriptionService.grantAccess({
                        chat_id: targetChatId,
                        duration
                    });

                    const durationText = duration === 'forever'
                        ? '♾ Назавжди'
                        : `🗓 1 місяць (до ${moment(result.expiresAt).format('DD.MM.YYYY HH:mm')})`;

                    await ctx.editMessageText(
                        `✅ <b>Доступ успішно видано!</b>\n\n` +
                        `👤 Користувач: ${result.user.username ? '@' + result.user.username : result.user.chat_id} (<code>${result.user.chat_id}</code>)\n` +
                        `⏳ Термін: <b>${durationText}</b>` +
                        (result.inviteLink ? `\n\n🔗 <b>Посилання-запрошення:</b>\n${result.inviteLink}\n\n<i>(Користувачу також надіслано сповіщення у боті)</i>` : ''),
                        { parse_mode: 'HTML' }
                    );
                    answer = 'Доступ видано!';
                }
            }
        }

        if (deleteMessage) {
            await sender.deleteMessage(chat_id, message_id);
        }

        if (answer) {
            await ctx.answerCbQuery(answer, true);
        } else {
            await ctx.answerCbQuery().catch(() => {});
        }

        if (response_message) {
            sender.enqueue({
                chat_id,
                message: response_message
            });
        }
    }

    return next();
};

const CHANNEL_ID = process.env.CHANNEL_ID;

const chatJoinRequest = async (ctx) => {
    try {
        const update = ctx.update.chat_join_request;
        if (!update) return;

        const { chat, from, invite_link } = update;
        const targetChatId = String(chat.id);

        if (CHANNEL_ID && targetChatId !== String(CHANNEL_ID)) {
            return;
        }

        const userId = String(from.id);
        const user = await userDBService.get({ chat_id: userId });

        const now = new Date();
        const hasActiveSubscription = user &&
            user.subscriptionStatus === 'active' &&
            (!user.subscriptionExpiresAt || new Date(user.subscriptionExpiresAt) > now);

        if (hasActiveSubscription) {
            await ctx.telegram.callApi('approveChatJoinRequest', {
                chat_id: chat.id,
                user_id: from.id
            });
            console.log(`[chatJoinRequest] Approved join request for user ${userId} (@${from.username || 'unknown'})`);

            await userDBService.update({ chat_id: userId }, {
                joinedChannel: true
            });

            // Отзываем инвайт-ссылку, чтобы по ней больше никто не мог даже отправить заявку
            if (invite_link && invite_link.invite_link) {
                await sender.revokeInviteLink(chat.id, invite_link.invite_link);
            }
        } else {
            await ctx.telegram.callApi('declineChatJoinRequest', {
                chat_id: chat.id,
                user_id: from.id
            });
            console.log(`[chatJoinRequest] Declined unauthorized join request from user ${userId} (@${from.username || 'unknown'})`);
        }
    } catch (error) {
        console.error('[chatJoinRequest error]:', error);
    }
};

module.exports = {
    start,
    commands,
    cb,
    chatJoinRequest
};
