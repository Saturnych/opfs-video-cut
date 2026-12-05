import { ALL_FORMATS, EncodedPacketSink, Input } from 'mediabunny';
import { RangeCounter } from '../lib/ranges';
import { detectBFrames } from './keyframes';
import { createCountingSource } from './source';

export interface MediaInfo {
  fileName: string;
  fileBytes: number;
  duration: number;
  bytesRead: number;
  uniqueBytesRead: number;
  video: {
    codec: string;
    codedWidth: number;
    codedHeight: number;
    rotation: 0 | 90 | 180 | 270;
    frameRate: number | null;
    bitrate: number | null;
    keyframeInterval: number | null;
    firstKeyframes: number[];
    hasBFrames: boolean;
  } | null;
  audio: {
    codec: string;
    sampleRate: number | null;
    numberOfChannels: number | null;
  } | null;
  warnings: string[];
}

export async function inspectMedia(file: Blob & { name?: string }): Promise<MediaInfo> {
  const counter = new RangeCounter();
  const input = new Input({
    formats: ALL_FORMATS,
    source: createCountingSource(file, counter),
  });
  const warnings: string[] = [];
  try {
    const duration = await input.computeDuration();
    const videoTrack = await input.getPrimaryVideoTrack();
    const audioTrack = await input.getPrimaryAudioTrack();
    let video: MediaInfo['video'] = null;
    if (videoTrack) {
      const codec = await videoTrack.getCodec();
      if (!codec) warnings.push('Видеокодек не распознан. Экспорт MP4, скорее всего, не соберётся.');
      const [width, height, rotation, stats, sink] = await Promise.all([
        videoTrack.getCodedWidth(),
        videoTrack.getCodedHeight(),
        videoTrack.getRotation(),
        videoTrack.computePacketStats(48, { metadataOnly: true }),
        Promise.resolve(new EncodedPacketSink(videoTrack)),
      ]);
      const firstKeyframes: number[] = [];
      let packet = await sink.getFirstKeyPacket({ metadataOnly: true });
      while (packet && firstKeyframes.length < 8) {
        firstKeyframes.push(packet.timestamp);
        packet = await sink.getNextKeyPacket(packet, { metadataOnly: true });
      }
      const gaps = firstKeyframes.slice(1).map((time, index) => time - firstKeyframes[index]);
      const keyframeInterval = gaps.length
        ? gaps.slice().sort((a, b) => a - b)[Math.floor(gaps.length / 2)]
        : null;
      const hasBFrames = await detectBFrames(sink, duration / 2);
      video = {
        codec: codec ?? 'unknown',
        codedWidth: width,
        codedHeight: height,
        rotation,
        frameRate: Number.isFinite(stats.averagePacketRate) ? stats.averagePacketRate : null,
        bitrate: Number.isFinite(stats.averageBitrate) ? stats.averageBitrate : null,
        keyframeInterval,
        firstKeyframes,
        hasBFrames,
      };
      if (codec && codec !== 'avc' && codec !== 'hevc' && codec !== 'av1' && codec !== 'vp9') {
        warnings.push(`Кодек ${codec} может не лечь в MP4 без перекодирования.`);
      }
    } else {
      warnings.push('В файле нет видеодорожки.');
    }

    let audio: MediaInfo['audio'] = null;
    if (audioTrack) {
      const codec = await audioTrack.getCodec();
      const config = await audioTrack.getDecoderConfig();
      audio = {
        codec: codec ?? 'unknown',
        sampleRate: config?.sampleRate ?? null,
        numberOfChannels: config?.numberOfChannels ?? null,
      };
      if (codec && codec !== 'aac' && codec !== 'opus' && codec !== 'mp3' && codec !== 'flac') {
        warnings.push(`Аудиокодек ${codec} может не скопироваться в MP4. Дорожка будет пропущена, если muxer её отвергнет.`);
      }
    }

    const tracks = await input.getTracks();
    if (tracks.length > (videoTrack ? 1 : 0) + (audioTrack ? 1 : 0)) {
      warnings.push('Лишние дорожки (субтитры, вторая камера) в этот прототип не попадают.');
    }

    return {
      fileName: file.name || 'video',
      fileBytes: file.size,
      duration,
      bytesRead: counter.rawBytes,
      uniqueBytesRead: counter.uniqueBytes,
      video,
      audio,
      warnings,
    };
  } finally {
    input.dispose();
  }
}
