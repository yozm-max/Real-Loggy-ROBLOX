import { EmbedBuilder } from 'discord.js';
import { logger } from '../../../utils/logger.js';

import { InteractionHelper } from '../../../utils/interactionHelper.js';
export default {
    async execute(interaction, config, client) {
        await InteractionHelper.safeDefer(interaction);

        const guildId = interaction.guildId;

        const members = await interaction.guild.members.fetch();
        const botCount = members.filter(member => member.user.bot).size;

        const embed = new EmbedBuilder()
            .setColor(0x00FF00)
            .setTitle('Server Member Count')
            .setDescription(`**${interaction.guild.name}**\n\nMember Count: ${members.size}\nBots: ${botCount}`);

        await InteractionHelper.safeEditReply(interaction, {
            embeds: [embed]
        });

        logger.info('Member count retrieved successfully', {
            userId: interaction.user.id,
            guildId,
            memberCount: members.size,
            botCount,
            commandName: 'membercount_show'
        });
    }
};
