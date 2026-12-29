import { Bot, Cable, UserRound } from 'lucide-react';

export const roomParticipantStyles = {
  user: {
    icon: UserRound,
    color:
      'bg-orange-100 text-orange-800 dark:bg-orange-950 dark:text-orange-200',
  },
  agent: { icon: Bot, color: 'bg-primary/10 text-primary' },
  a2a: {
    icon: Cable,
    color:
      'bg-violet-100 text-violet-800 dark:bg-violet-950 dark:text-violet-200',
  },
};
