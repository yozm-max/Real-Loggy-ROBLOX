import { EmbedBuilder } from 'discord.js';
import { logger } from '../../../utils/logger.js';
import { InteractionHelper } from '../../../utils/interactionHelper.js';

export default {
    async execute(interaction, config, client) {
        await InteractionHelper.safeDefer(interaction);

        const { guild } = interaction;
        const members = await guild.members.fetch();
        const bots = members.filter(member => member.user.bot).size;

        const embed = new EmbedBuilder()
            .setColor(0x57F287)
            .setAuthor({
                name: guild.name,
                iconURL: guild.iconURL() ?? undefined
            })
            .addFields(
                { name: 'Member Count', value: `${members.size}`, inline: true },
                { name: 'Bots', value: `${bots}`, inline: true }
            );

        await InteractionHelper.safeEditReply(interaction, {
            embeds: [embed]
        });

        logger.info('Member count retrieved successfully', {
            userId: interaction.user.id,
            guildId: guild.id,
            memberCount: members.size,
            botCount: bots,
            commandName: 'membercount'
        });
    }
};
