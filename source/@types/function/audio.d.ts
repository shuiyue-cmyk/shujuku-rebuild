type Audio = {
  title: string;
  url: string;
};

type AudioWithOptionalTitle = {
  title?: string;
  url: string;
};

declare function playAudio(type: 'bgm' | 'ambient', audio: AudioWithOptionalTitle): void;

declare function pauseAudio(type: 'bgm' | 'ambient'): void;

declare function getAudioList(type: 'bgm' | 'ambient'): Audio[];

declare function replaceAudioList(type: 'bgm' | 'ambient', audio_list: AudioWithOptionalTitle[]): void;

declare function appendAudioList(type: 'bgm' | 'ambient', audio_list: AudioWithOptionalTitle[]): void;

type AudioSettings = {
  enabled: boolean;
  mode: 'repeat_one' | 'repeat_all' | 'shuffle' | 'play_one_and_stop';
  muted: boolean;
  volume: number;
};

declare function getAudioSettings(type: 'bgm' | 'ambient'): AudioSettings;

declare function setAudioSettings(type: 'bgm' | 'ambient', settings: Partial<AudioSettings>): void;
