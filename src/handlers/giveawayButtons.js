import {
    MessageFlags,
    PermissionFlagsBits,
    EmbedBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    ModalBuilder,
    TextInputBuilder,
    TextInputStyle,
    UserSelectMenuBuilder
} from 'discord.js';
import { successEmbed } from '../utils/embeds.js';
import { logger } from '../utils/logger.js';
import { TitanBotError, ErrorTypes, handleInteractionError, replyUserError } from '../utils/errorHandler.js';
import { 
    getGuildGiveaways, 
    saveGiveaway, 
    isGiveawayEnded 
} from '../utils/giveaways.js';
import { Mutex } from '../utils/mutex.js';
import { 
    selectWinners,
    isUserRateLimited,
    recordUserInteraction,
    createGiveawayButtons,
    editGiveawayMessage
} from '../services/giveawayService.js';
import { logEvent, EVENT_TYPES } from '../services/loggingService.js';

// Shown on a second click, with a button to leave the giveaway
async function offerLeave(interaction, client) {
    const giveawayMessage = interaction.message;

    await interaction.reply({
        content: 'You\'ve already entered this giveaway! If you would like to leave, click the "Leave Giveaway" button!',
        components: [new ActionRowBuilder().addComponents(
            new ButtonBuilder()
                .setCustomId('gp_leave')
                .setLabel('Leave Giveaway')
                .setStyle(ButtonStyle.Danger),
        )],
        flags: MessageFlags.Ephemeral
    });

    const reply = await interaction.fetchReply();
    const collector = reply.createMessageComponentCollector({ time: 10 * 60 * 1000, max: 1 });

    collector.on('collect', async (i) => {
        try {
            await i.deferUpdate();
            let result = 'This giveaway has already ended.';

            await Mutex.runExclusive(`giveaway:${giveawayMessage.id}`, async () => {
                const guildGiveaways = await getGuildGiveaways(client, i.guildId);
                const giveaway = guildGiveaways.find(g => g.messageId === giveawayMessage.id);

                if (!giveaway || giveaway.ended || giveaway.isEnded || isGiveawayEnded(giveaway)) return;

                giveaway.participants = (giveaway.participants || []).filter((id) => id !== i.user.id);
                await saveGiveaway(client, i.guildId, giveaway);

                // Only the count changes, so the embed and image stay untouched
                await giveawayMessage.edit({
                    components: [createGiveawayButtons(false, giveaway.participants.length)]
                });
                result = 'You have left the giveaway.';
            });

            await i.editReply({ content: result, components: [] });
        } catch (error) {
            logger.error('Error leaving giveaway:', error);
        }
    });
}

export const giveawayJoinHandler = {
    customId: 'giveaway_join',
    async execute(interaction, client) {
        try {
            
            if (isUserRateLimited(interaction.user.id, interaction.message.id)) {
                return replyUserError(interaction, { type: ErrorTypes.RATE_LIMIT, message: 'Please wait a moment before interacting with this giveaway again.' });
            }

            await recordUserInteraction(interaction.user.id, interaction.message.id);

            const lockKey = `giveaway:${interaction.message.id}`;
            await Mutex.runExclusive(lockKey, async () => {
                const guildGiveaways = await getGuildGiveaways(client, interaction.guildId);
                const giveaway = guildGiveaways.find(g => g.messageId === interaction.message.id);

                if (!giveaway) {
                    throw new TitanBotError(
                        'Giveaway not found in database',
                        ErrorTypes.VALIDATION,
                        'This giveaway is no longer active.',
                        { messageId: interaction.message.id, guildId: interaction.guildId }
                    );
                }

                const endedByTime = isGiveawayEnded(giveaway);
                const endedByFlag = giveaway.ended || giveaway.isEnded;

                if (endedByTime || endedByFlag) {
                    return replyUserError(interaction, { type: ErrorTypes.UNKNOWN, message: 'This giveaway has already ended.' });
                }

                const participants = giveaway.participants || [];
                const userId = interaction.user.id;

                if (participants.includes(userId)) {
                    return offerLeave(interaction, client);
                }

                participants.push(userId);
                giveaway.participants = participants;

                await saveGiveaway(client, interaction.guildId, giveaway);

                logger.debug(`User ${interaction.user.tag} joined giveaway ${interaction.message.id}`);

                // Only the count changes, so the embed and image stay untouched
                const updatedRow = createGiveawayButtons(false, participants.length);

                await interaction.message.edit({
                    components: [updatedRow]
                });

                await interaction.reply({
                    embeds: [
                        successEmbed(
                            'Success! You have entered the giveaway! 🎉',
                            `Good luck! There are now ${participants.length} entry/entries.`
                        )
                    ],
                    flags: MessageFlags.Ephemeral
                });
            });
        } catch (error) {
            logger.error('Error in giveaway join handler:', error);
            await handleInteractionError(interaction, error, {
                type: 'button',
                customId: 'giveaway_join',
                handler: 'giveaway'
            });
        }
    }
};

export const giveawayEndHandler = {
    customId: 'giveaway_end',
    async execute(interaction, client) {
        try {
            
            if (!interaction.inGuild()) {
                throw new TitanBotError(
                    'Button used outside guild',
                    ErrorTypes.VALIDATION,
                    'This button can only be used in a server.',
                    { userId: interaction.user.id }
                );
            }

            if (!interaction.member.permissions.has(PermissionFlagsBits.ManageGuild)) {
                return replyUserError(interaction, { type: ErrorTypes.PERMISSION, message: 'You need the \'Manage Server\' permission to end a giveaway.' });
            }

            const guildGiveaways = await getGuildGiveaways(client, interaction.guildId);
            const giveaway = guildGiveaways.find(g => g.messageId === interaction.message.id);

            if (!giveaway) {
                throw new TitanBotError(
                    'Giveaway not found in database',
                    ErrorTypes.VALIDATION,
                    'This giveaway is no longer active.',
                    { messageId: interaction.message.id, guildId: interaction.guildId }
                );
            }

            if (giveaway.ended || giveaway.isEnded || isGiveawayEnded(giveaway)) {
                throw new TitanBotError(
                    'Giveaway already ended',
                    ErrorTypes.VALIDATION,
                    'This giveaway has already ended.',
                    { messageId: interaction.message.id }
                );
            }

            const participants = giveaway.participants || [];
            const winners = selectWinners(participants, giveaway.winnerCount);

            giveaway.ended = true;
            giveaway.isEnded = true;
            giveaway.winnerIds = winners;
            giveaway.endedAt = new Date().toISOString();
            giveaway.endedBy = interaction.user.id;

            await saveGiveaway(client, interaction.guildId, giveaway);

            logger.info(`Giveaway ended via button by ${interaction.user.tag}: ${interaction.message.id}`);

            await editGiveawayMessage(interaction.message, giveaway, 'ended', winners, {
                content: '🎉 **GIVEAWAY ENDED** 🎉',
                components: [createGiveawayButtons(true, participants.length)]
            });
            await saveGiveaway(client, interaction.guildId, giveaway);

            try {
                await logEvent({
                    client,
                    guildId: interaction.guildId,
                    eventType: EVENT_TYPES.GIVEAWAY_WINNER,
                    data: {
                        description: `Giveaway ended with ${winners.length} winner(s)`,
                        channelId: interaction.channelId,
                        userId: interaction.user.id,
                        fields: [
                            {
                                name: '🎁 Prize',
                                value: giveaway.prize || 'Mystery Prize!',
                                inline: true
                            },
                            {
                                name: '🏆 Winners',
                                value: winners.length > 0 
                                    ? winners.map(id => `<@${id}>`).join(', ')
                                    : 'No valid entries',
                                inline: false
                            },
                            {
                                name: '👥 Total Entries',
                                value: participants.length.toString(),
                                inline: true
                            }
                        ]
                    }
                });
            } catch (logError) {
                logger.debug('Error logging giveaway end event:', logError);
            }

            await interaction.reply({
                embeds: [
                    successEmbed(
                        `Giveaway Ended ✅`,
                        `The giveaway has been ended and ${winners.length} winner(s) have been selected!`
                    )
                ],
                flags: MessageFlags.Ephemeral
            });

        } catch (error) {
            logger.error('Error in giveaway end handler:', error);
            await handleInteractionError(interaction, error, {
                type: 'button',
                customId: 'giveaway_end',
                handler: 'giveaway'
            });
        }
    }
};

export const giveawayRerollHandler = {
    customId: 'giveaway_reroll',
    async execute(interaction, client) {
        try {
            
            if (!interaction.inGuild()) {
                throw new TitanBotError(
                    'Button used outside guild',
                    ErrorTypes.VALIDATION,
                    'This button can only be used in a server.',
                    { userId: interaction.user.id }
                );
            }

            if (!interaction.member.permissions.has(PermissionFlagsBits.ManageGuild)) {
                return replyUserError(interaction, { type: ErrorTypes.PERMISSION, message: 'You need the \'Manage Server\' permission to reroll a giveaway.' });
            }

            const guildGiveaways = await getGuildGiveaways(client, interaction.guildId);
            const giveaway = guildGiveaways.find(g => g.messageId === interaction.message.id);

            if (!giveaway) {
                throw new TitanBotError(
                    'Giveaway not found in database',
                    ErrorTypes.VALIDATION,
                    'This giveaway is no longer active.',
                    { messageId: interaction.message.id, guildId: interaction.guildId }
                );
            }

            if (!giveaway.ended && !giveaway.isEnded) {
                throw new TitanBotError(
                    'Giveaway still active',
                    ErrorTypes.VALIDATION,
                    'This giveaway has not ended yet. Please end it first.',
                    { messageId: interaction.message.id }
                );
            }

            const participants = giveaway.participants || [];
            
            if (participants.length === 0) {
                throw new TitanBotError(
                    'No participants to reroll',
                    ErrorTypes.VALIDATION,
                    'There are no entries to reroll from.',
                    { messageId: interaction.message.id }
                );
            }

            const newWinners = selectWinners(participants, giveaway.winnerCount);

            giveaway.winnerIds = newWinners;
            giveaway.rerolledAt = new Date().toISOString();
            giveaway.rerolledBy = interaction.user.id;

            await saveGiveaway(client, interaction.guildId, giveaway);

            logger.info(`Giveaway rerolled via button by ${interaction.user.tag}: ${interaction.message.id}`);

            await editGiveawayMessage(interaction.message, giveaway, 'reroll', newWinners, {
                content: '🔄 **GIVEAWAY REROLLED** 🔄',
                components: [createGiveawayButtons(true, participants.length)]
            });
            await saveGiveaway(client, interaction.guildId, giveaway);

            try {
                await logEvent({
                    client,
                    guildId: interaction.guildId,
                    eventType: EVENT_TYPES.GIVEAWAY_REROLL,
                    data: {
                        description: `Giveaway rerolled`,
                        channelId: interaction.channelId,
                        userId: interaction.user.id,
                        fields: [
                            {
                                name: '🎁 Prize',
                                value: giveaway.prize || 'Mystery Prize!',
                                inline: true
                            },
                            {
                                name: '🏆 New Winners',
                                value: newWinners.map(id => `<@${id}>`).join(', '),
                                inline: false
                            },
                            {
                                name: '👥 Total Entries',
                                value: participants.length.toString(),
                                inline: true
                            }
                        ]
                    }
                });
            } catch (logError) {
                logger.debug('Error logging giveaway reroll event:', logError);
            }

            await interaction.reply({
                embeds: [
                    successEmbed(
                        'Giveaway Rerolled ✅',
                        `New winner(s) have been selected!`
                    )
                ],
                flags: MessageFlags.Ephemeral
            });

        } catch (error) {
            logger.error('Error in giveaway reroll handler:', error);
            await handleInteractionError(interaction, error, {
                type: 'button',
                customId: 'giveaway_reroll',
                handler: 'giveaway'
            });
        }
    }
};

const PAGE_SIZE = 10;

// Builds the participants list that only the clicker can see
function buildParticipantsView(giveaway, viewerId, page, canRemove) {
    const participants = giveaway.participants || [];
    const totalPages = Math.max(1, Math.ceil(participants.length / PAGE_SIZE));
    const current = Math.min(Math.max(page, 0), totalPages - 1);
    const start = current * PAGE_SIZE;

    const list = participants
        .slice(start, start + PAGE_SIZE)
        .map((id, index) => `${start + index + 1}. <@${id}> (**1** entry)`)
        .join('\n') || 'Nobody has entered yet.';

    const entered = participants.includes(viewerId);
    const winnerCount = giveaway.winnerCount || 1;
    const chance = entered ? Math.min(100, (winnerCount / participants.length) * 100) : 0;

    const embed = new EmbedBuilder()
        .setColor(0xe67e22)
        .setTitle(`👥 Giveaway Participants (Page ${current + 1}/${totalPages})`)
        .setDescription([
            `These are the members that have participated in the giveaway of **${giveaway.prize}**:`,
            '',
            list,
            '',
            `Total Participants: **${participants.length}**`,
            `Total Entries: **${participants.length}**`,
            '',
            `Your Entries: **${entered ? 1 : 0}**`,
            `Your Chance of Winning: **${Number(chance.toFixed(2))}%**`,
        ].join('\n'));

    const button = (id, style, disabled) =>
        new ButtonBuilder().setCustomId(id).setStyle(style).setDisabled(disabled);

    const components = [
        new ActionRowBuilder().addComponents(
            button('gp_prev', ButtonStyle.Secondary, current === 0).setEmoji('◀️'),
            button('gp_goto', ButtonStyle.Secondary, totalPages === 1).setLabel('Go To Page'),
            button('gp_next', ButtonStyle.Secondary, current >= totalPages - 1).setEmoji('▶️'),
        ),
    ];

    const ended = giveaway.ended || giveaway.isEnded || isGiveawayEnded(giveaway);
    if (canRemove && !ended && participants.length > 0) {
        components.push(new ActionRowBuilder().addComponents(
            button('gp_remove', ButtonStyle.Danger, false).setLabel('Remove A Participant'),
        ));
    }

    return { embeds: [embed], components, page: current };
}

// Registered as giveaway_view, now used by the Participants button
export const giveawayViewHandler = {
    customId: 'giveaway_view',
    async execute(interaction, client) {
        try {
            if (!interaction.inGuild()) {
                throw new TitanBotError(
                    'Button used outside guild',
                    ErrorTypes.VALIDATION,
                    'This button can only be used in a server.',
                    { userId: interaction.user.id }
                );
            }

            const giveawayMessage = interaction.message;
            const viewerId = interaction.user.id;
            const canRemove = interaction.member.permissions.has(PermissionFlagsBits.ManageGuild);

            const loadGiveaway = async () => {
                const guildGiveaways = await getGuildGiveaways(client, interaction.guildId);
                const giveaway = guildGiveaways.find(g => g.messageId === giveawayMessage.id);
                if (!giveaway) {
                    throw new TitanBotError(
                        'Giveaway not found in database',
                        ErrorTypes.VALIDATION,
                        'This giveaway could not be found.',
                        { messageId: giveawayMessage.id, guildId: interaction.guildId }
                    );
                }
                return giveaway;
            };

            let page = 0;
            const first = buildParticipantsView(await loadGiveaway(), viewerId, page, canRemove);
            await interaction.reply({
                embeds: first.embeds,
                components: first.components,
                flags: MessageFlags.Ephemeral
            });

            const reply = await interaction.fetchReply();
            const collector = reply.createMessageComponentCollector({ time: 10 * 60 * 1000 });

            const render = async () => {
                const view = buildParticipantsView(await loadGiveaway(), viewerId, page, canRemove);
                page = view.page;
                return { content: '', embeds: view.embeds, components: view.components };
            };

            collector.on('collect', async (i) => {
                try {
                    if (i.customId === 'gp_prev' || i.customId === 'gp_next') {
                        page += i.customId === 'gp_next' ? 1 : -1;
                        await i.update(await render());
                    } else if (i.customId === 'gp_goto') {
                        const modalId = `gp_modal_${i.id}`;
                        await i.showModal(new ModalBuilder()
                            .setCustomId(modalId)
                            .setTitle('Go To Page')
                            .addComponents(new ActionRowBuilder().addComponents(
                                new TextInputBuilder()
                                    .setCustomId('page')
                                    .setLabel('Page number')
                                    .setStyle(TextInputStyle.Short)
                                    .setRequired(true),
                            )));

                        const submit = await i.awaitModalSubmit({
                            filter: (m) => m.customId === modalId,
                            time: 60000
                        }).catch(() => null);
                        if (!submit) return;

                        const wanted = parseInt(submit.fields.getTextInputValue('page'), 10);
                        if (Number.isInteger(wanted)) page = wanted - 1;
                        await submit.update(await render());
                    } else if (i.customId === 'gp_remove') {
                        await i.update({
                            content: 'Choose the participant to remove:',
                            embeds: [],
                            components: [new ActionRowBuilder().addComponents(
                                new UserSelectMenuBuilder()
                                    .setCustomId('gp_select')
                                    .setPlaceholder('Select a member'),
                            )]
                        });
                    } else if (i.customId === 'gp_select') {
                        if (!i.member.permissions.has(PermissionFlagsBits.ManageGuild)) return;
                        await i.deferUpdate();

                        const removedId = i.values[0];
                        await Mutex.runExclusive(`giveaway:${giveawayMessage.id}`, async () => {
                            const giveaway = await loadGiveaway();
                            const ended = giveaway.ended || giveaway.isEnded || isGiveawayEnded(giveaway);
                            const participants = giveaway.participants || [];
                            if (ended || !participants.includes(removedId)) return;

                            giveaway.participants = participants.filter((id) => id !== removedId);
                            await saveGiveaway(client, interaction.guildId, giveaway);

                            await giveawayMessage.edit({
                                components: [createGiveawayButtons(false, giveaway.participants.length)]
                            });
                        });

                        await i.editReply(await render());
                    }
                } catch (error) {
                    logger.error('Error in participants menu:', error);
                }
            });
        } catch (error) {
            logger.error('Error in giveaway participants handler:', error);
            await handleInteractionError(interaction, error, {
                type: 'button',
                customId: 'giveaway_view',
                handler: 'giveaway'
            });
        }
    }
};
