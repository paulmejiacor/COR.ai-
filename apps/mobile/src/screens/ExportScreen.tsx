import { useState } from 'react';
import { Alert, Image, Pressable, ScrollView, TextInput, View, StyleSheet } from 'react-native';
import type { ImageResult } from 'expo-image-manipulator';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import { Screen, Header, Text, SectionLabel, Button, SegmentedControl, useTheme } from '@cor/design-system';
import { EXPORT_PRESETS, type ExportPresetId, type ExportFileFormat } from '@cor/shared-types';
import { resolveExportSpec } from '@cor/image-processing';
import type { RootStackParamList } from '../navigation/types';
import { exportImageToSpec, reencodeImage } from '../lib/exportImage';
import { saveImageToDevice } from '../lib/saveImage';

function getImageSize(uri: string): Promise<{ width: number; height: number }> {
  return new Promise((resolve, reject) => {
    Image.getSize(uri, (width, height) => resolve({ width, height }), reject);
  });
}

type Props = NativeStackScreenProps<RootStackParamList, 'Export'>;

// Se redujo de 7 opciones a 3: la mayoría eran variaciones del mismo
// tamaño (Instagram Post y WhatsApp son ambos 1080×1080; Facebook y Web
// son casi la misma proporción) — solo agregaban ruido a elegir sin
// cambiar nada útil. "Original" es la recomendada: no recorta el auto, no
// pierde calidad, y sirve igual para web, Instagram o WhatsApp porque
// ninguno de esos exige ya una medida exacta.
const FORMAT_TILES: Array<{ id: ExportPresetId; label: string; subtitle: string }> = [
  { id: 'original', label: 'Original', subtitle: 'Sin recorte · recomendada' },
  { id: 'instagram_post', label: 'Cuadrado', subtitle: '1080 × 1080' },
  { id: 'custom', label: 'Personalizado', subtitle: 'A tu medida' },
];

const FORMAT_OPTIONS: { value: ExportFileFormat; label: string }[] = [
  { value: 'jpg', label: 'JPG' },
  { value: 'png', label: 'PNG' },
  { value: 'webp', label: 'WebP' },
];

/**
 * El logo de COR ya viene horneado en la foto desde que se generó (ver
 * useWatermarkBaker, usado en Procesando/Lote) — todas las fotos lo
 * llevan siempre, sin que el asesor tenga que elegirlo aquí. Exportar ya
 * no hace su propio paso de marca de agua: solo recorta/reencoda al
 * formato elegido.
 */
export function ExportScreen({ route, navigation }: Props) {
  const { resultImageUri, photoWidth, photoHeight } = route.params;
  const theme = useTheme();

  // "Original" conserva la composición completa que generó la IA — un preset
  // cuadrado como punto de partida recorta agresivamente una escena panorámica,
  // dejando "sin aire" alrededor del auto antes de que el usuario elija algo.
  const [presetId, setPresetId] = useState<ExportPresetId>('original');
  const [customWidth, setCustomWidth] = useState(String(photoWidth));
  const [customHeight, setCustomHeight] = useState(String(photoHeight));
  const [customFormat, setCustomFormat] = useState<ExportFileFormat>('jpg');

  const [exporting, setExporting] = useState(false);
  const [exported, setExported] = useState<ImageResult | null>(null);

  const handleExport = async () => {
    setExporting(true);
    setExported(null);
    try {
      const custom =
        presetId === 'custom'
          ? { width: parseInt(customWidth, 10) || photoWidth, height: parseInt(customHeight, 10) || photoHeight, format: customFormat }
          : undefined;
      const spec = resolveExportSpec(presetId, custom);
      // El resultado de la IA no necesariamente sale con el mismo tamaño que
      // la foto original que mandamos — recortar usando photoWidth/photoHeight
      // (los de la foto de entrada) calcula un rectángulo que puede caer
      // fuera de los límites reales de la imagen generada. Medimos el tamaño
      // real antes de recortar.
      const { width: realWidth, height: realHeight } = await getImageSize(resultImageUri);
      // "Original" debe conservar la composición completa que generó la IA —
      // el preset trae un target cuadrado (para su calidad/formato), pero acá
      // se ignora ese ancho/alto y solo se reencoda, sin recortar nada.
      const final =
        presetId === 'original'
          ? await reencodeImage(resultImageUri, spec.format, spec.quality)
          : await exportImageToSpec(resultImageUri, realWidth, realHeight, spec);
      setExported(final);
    } catch (error) {
      Alert.alert('No se pudo exportar', String(error));
    } finally {
      setExporting(false);
    }
  };

  const handleDownloadExported = async () => {
    if (!exported) return;
    try {
      const result = await saveImageToDevice(exported.uri);
      if (result.method === 'library') Alert.alert('Descargada', 'La imagen se guardó en tu galería.');
      else if (result.method === 'folder') Alert.alert('Descargada', 'La imagen se guardó en la carpeta que elegiste.');
      else if (result.method === 'unavailable') {
        Alert.alert('No se pudo guardar', 'Este dispositivo no permite guardar ni compartir la imagen desde aquí.');
      }
      // 'share' abre el selector nativo — no hace falta una alerta propia.
    } catch (error) {
      Alert.alert('No se pudo descargar', String(error));
    }
  };

  return (
    <Screen padded={false}>
      <View style={{ paddingHorizontal: theme.spacing.xl }}>
        <Header title="Exportar" onBack={() => navigation.goBack()} />
      </View>

      <ScrollView contentContainerStyle={{ paddingHorizontal: theme.spacing.xl, paddingBottom: theme.spacing.xl }}>
        <SectionLabel>Exportar</SectionLabel>
        <Text variant="title" style={{ marginTop: theme.spacing.md, marginBottom: theme.spacing.lg }}>
          Elige el formato
        </Text>

        <View
          style={[
            styles.preview,
            { aspectRatio: photoWidth / photoHeight, borderRadius: theme.radii.lg, backgroundColor: theme.colors.surface },
          ]}
        >
          <Image source={{ uri: resultImageUri }} resizeMode="cover" style={styles.previewImage} />
        </View>

        <View style={[styles.grid, { marginTop: theme.spacing.lg }]}>
          {FORMAT_TILES.map((tile) => {
            const selected = tile.id === presetId;
            return (
              <Pressable
                key={tile.id}
                onPress={() => setPresetId(tile.id)}
                style={[
                  styles.tile,
                  {
                    borderRadius: theme.radii.md,
                    backgroundColor: theme.colors.surface,
                    borderColor: selected ? theme.colors.accent : theme.colors.border,
                    borderWidth: selected ? 1.5 : StyleSheet.hairlineWidth,
                  },
                ]}
              >
                <Text variant="bodySmall" color={selected ? 'accent' : 'primary'}>
                  {tile.label}
                </Text>
                <Text variant="caption" color="secondary" style={{ marginTop: 2 }}>
                  {tile.subtitle}
                </Text>
              </Pressable>
            );
          })}
        </View>

        {presetId === 'custom' ? (
          <View style={{ marginTop: theme.spacing.lg, gap: theme.spacing.sm }}>
            <View style={styles.customRow}>
              <TextInput
                value={customWidth}
                onChangeText={setCustomWidth}
                keyboardType="number-pad"
                placeholder="Ancho"
                placeholderTextColor={theme.colors.textSecondary}
                style={[styles.customInput, { color: theme.colors.textPrimary, borderColor: theme.colors.border }]}
              />
              <Text variant="body" color="secondary">
                ×
              </Text>
              <TextInput
                value={customHeight}
                onChangeText={setCustomHeight}
                keyboardType="number-pad"
                placeholder="Alto"
                placeholderTextColor={theme.colors.textSecondary}
                style={[styles.customInput, { color: theme.colors.textPrimary, borderColor: theme.colors.border }]}
              />
            </View>
            <SegmentedControl options={FORMAT_OPTIONS} value={customFormat} onChange={setCustomFormat} />
          </View>
        ) : null}

        <View style={{ marginTop: theme.spacing.xxl }}>
          <Button label={exporting ? 'EXPORTANDO…' : 'EXPORTAR'} fullWidth onPress={handleExport} disabled={exporting} />
        </View>

        {exported ? (
          <View
            style={[
              styles.resultBox,
              { marginTop: theme.spacing.lg, borderRadius: theme.radii.lg, borderColor: theme.colors.border },
            ]}
          >
            <Image source={{ uri: exported.uri }} resizeMode="cover" style={styles.resultThumb} />
            <View style={{ flex: 1 }}>
              <Text variant="bodySmall">Exportación lista</Text>
              <Text variant="caption" color="secondary" style={{ marginTop: 2 }}>
                {exported.width} × {exported.height}
              </Text>
              <Pressable onPress={handleDownloadExported} style={{ marginTop: theme.spacing.xs }}>
                <Text variant="bodySmall" color="accent">
                  Descargar imagen
                </Text>
              </Pressable>
            </View>
          </View>
        ) : null}
      </ScrollView>
    </Screen>
  );
}

const styles = StyleSheet.create({
  preview: {
    width: '100%',
    overflow: 'hidden',
    position: 'relative',
  },
  previewImage: {
    width: '100%',
    height: '100%',
  },
  grid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 10,
  },
  tile: {
    width: '31%',
    paddingVertical: 12,
    paddingHorizontal: 10,
    borderStyle: 'solid',
  },
  customRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  customInput: {
    flex: 1,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 10,
    paddingVertical: 10,
    paddingHorizontal: 12,
    fontSize: 15,
  },
  resultBox: {
    flexDirection: 'row',
    borderWidth: StyleSheet.hairlineWidth,
    padding: 12,
    gap: 12,
    alignItems: 'center',
  },
  resultThumb: {
    width: 56,
    height: 56,
    borderRadius: 8,
  },
});
