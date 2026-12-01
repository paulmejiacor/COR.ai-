import { useRef, useState, type ComponentRef } from 'react';
import { Alert, Image, Platform, Pressable, ScrollView, TextInput, View, StyleSheet } from 'react-native';
import { captureRef } from 'react-native-view-shot';
import * as MediaLibrary from 'expo-media-library/legacy';
import * as FileSystem from 'expo-file-system/legacy';
import * as Sharing from 'expo-sharing';
import type { ImageResult } from 'expo-image-manipulator';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import {
  Screen,
  Header,
  Text,
  SectionLabel,
  Button,
  SegmentedControl,
  Slider,
  Logo,
  LOGO_ASPECT_RATIO,
  useTheme,
} from '@cor/design-system';
import { EXPORT_PRESETS, type ExportPresetId, type ExportFileFormat, type WatermarkVariant, type WatermarkCorner } from '@cor/shared-types';
import { resolveExportSpec, computeWatermarkLayout, type WatermarkLayout } from '@cor/image-processing';
import type { RootStackParamList } from '../navigation/types';
import { exportImageToSpec, reencodeImage } from '../lib/exportImage';

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Tiempo agotado esperando: ${label}`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}

function getImageSize(uri: string): Promise<{ width: number; height: number }> {
  return new Promise((resolve, reject) => {
    Image.getSize(uri, (width, height) => resolve({ width, height }), reject);
  });
}

function computeWatermarkBox(
  containerWidth: number,
  containerHeight: number,
  layout: WatermarkLayout | null,
  corner: WatermarkCorner
): { left: number; top: number; width: number; height: number } | null {
  if (!layout || containerWidth <= 0) return null;
  const width = containerWidth * layout.widthRatio;
  const height = width / LOGO_ASPECT_RATIO;
  const anchorX = containerWidth * layout.xRatio;
  const anchorY = containerHeight * layout.yRatio;
  const isRight = corner.includes('right');
  const isBottom = corner.includes('bottom');
  return {
    left: isRight ? anchorX - width : anchorX,
    top: isBottom ? anchorY - height : anchorY,
    width,
    height,
  };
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

const WATERMARK_OPTIONS: { value: WatermarkVariant; label: string }[] = [
  { value: 'logo', label: 'Logo' },
  { value: 'logo_name', label: 'Logo + nombre' },
  { value: 'none', label: 'Sin marca' },
];

const CORNER_OPTIONS: { value: WatermarkCorner; label: string }[] = [
  { value: 'top_left', label: 'Sup. izquierda' },
  { value: 'top_right', label: 'Sup. derecha' },
  { value: 'bottom_left', label: 'Inf. izquierda' },
  { value: 'bottom_right', label: 'Inf. derecha' },
];

const FORMAT_OPTIONS: { value: ExportFileFormat; label: string }[] = [
  { value: 'jpg', label: 'JPG' },
  { value: 'png', label: 'PNG' },
  { value: 'webp', label: 'WebP' },
];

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

  const [watermarkVariant, setWatermarkVariant] = useState<WatermarkVariant>('logo');
  const [watermarkCorner, setWatermarkCorner] = useState<WatermarkCorner>('bottom_right');
  const [watermarkSize, setWatermarkSize] = useState(0.35);
  const [watermarkOpacity, setWatermarkOpacity] = useState(0.85);

  const [preview, setPreview] = useState({ width: 0, height: 0 });
  const [exporting, setExporting] = useState(false);
  const [exported, setExported] = useState<ImageResult | null>(null);

  const [captureImageUri, setCaptureImageUri] = useState<string | null>(null);
  const [captureSpec, setCaptureSpec] = useState<{ width: number; height: number } | null>(null);
  const hiddenViewRef = useRef<ComponentRef<typeof View>>(null);
  const captureImageLoadResolver = useRef<(() => void) | null>(null);
  const captureLogoLoadResolver = useRef<(() => void) | null>(null);

  const watermarkLayout = computeWatermarkLayout({
    variant: watermarkVariant,
    corner: watermarkCorner,
    size: watermarkSize,
    opacity: watermarkOpacity,
  });

  const watermarkBox = computeWatermarkBox(preview.width, preview.height, watermarkLayout, watermarkCorner);
  // La vista oculta de horneado se dibuja al tamaño REAL de exportación (no a
  // un ancho fijo chico como antes) — así captureRef() no escala hacia
  // arriba un render ya hecho en baja resolución, que era justo lo que
  // producía la pérdida de calidad reportada al exportar con marca de agua.
  const captureBox = captureSpec ? computeWatermarkBox(captureSpec.width, captureSpec.height, watermarkLayout, watermarkCorner) : null;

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
      const cropped =
        presetId === 'original'
          ? await reencodeImage(resultImageUri, spec.format, spec.quality)
          : await exportImageToSpec(resultImageUri, realWidth, realHeight, spec);

      // Para "Original" el destino de la marca de agua debe ser la resolución
      // real de la imagen, no el 4096x4096 fijo del preset: pedirle a
      // captureRef que rasterice más grande de lo que la vista realmente
      // tiene solo produce una imagen borrosa "estirada", no más detalle.
      const captureTarget = presetId === 'original' ? { width: realWidth, height: realHeight } : { width: spec.width, height: spec.height };

      if (watermarkVariant === 'none') {
        setExported(cropped);
        return;
      }

      // Hornea la marca en los píxeles reales: monta la composición (foto ya
      // recortada + logo) en la vista oculta y la rasteriza a la resolución
      // exacta del formato elegido — no es solo una vista previa. La foto
      // recortada es un archivo nuevo cada vez, así que sí esperamos su
      // evento de carga real; el logo es un recurso empaquetado en la app
      // (ya se mostró antes en la vista previa de esta misma pantalla), así
      // que no bloqueamos la exportación esperando su "onLoad" — en algunos
      // dispositivos ese evento nunca llega para imágenes locales estáticas,
      // y eso fue justo lo que dejó la exportación trabada. Cada paso tiene
      // además un límite de tiempo: si algo no responde, se entrega igual la
      // imagen recortada (sin marca) en vez de dejar la exportación trabada.
      try {
        setCaptureSpec(captureTarget);
        const baseReady = new Promise<void>((resolve) => {
          captureImageLoadResolver.current = resolve;
        });
        const logoReady = new Promise<void>((resolve) => {
          captureLogoLoadResolver.current = resolve;
        });
        setCaptureImageUri(cropped.uri);
        // Los límites de tiempo subieron (6s/8s -> 12s/20s): desde que se agregó
        // el escalado de nitidez por IA tras generar, "Original" trabaja con
        // imágenes bastante más grandes (~2x), y hornear la marca de agua en
        // ese tamaño real puede tardar más de los 8s que bastaban antes —
        // justo lo que produjo "Marca de agua no aplicada" en una demo real.
        await withTimeout(baseReady, 12000, 'cargar la foto recortada');
        await Promise.race([logoReady, new Promise((resolve) => setTimeout(resolve, 300))]);
        await new Promise((resolve) => setTimeout(resolve, 250));

        const rawUri = await withTimeout(
          // useRenderInContext: en una demo real en iPhone, el método por
          // defecto (drawViewHierarchyInRect) falló con "The view cannot be
          // captured... potential technical or security limitation" —
          // react-native-view-shot documenta este método alterno (CALayer
          // renderInContext) justo para ese caso.
          captureRef(hiddenViewRef, {
            format: 'png',
            quality: 1,
            result: 'tmpfile',
            width: captureTarget.width,
            height: captureTarget.height,
            useRenderInContext: true,
          }),
          20000,
          'capturar la marca de agua'
        );
        const final = await withTimeout(reencodeImage(rawUri, spec.format, spec.quality), 20000, 'convertir el formato final');
        setExported(final);
      } catch (watermarkError) {
        Alert.alert('Marca de agua no aplicada', `No se pudo aplicar la marca esta vez (${String(watermarkError)}). Se exportó la imagen sin marca.`);
        setExported(cropped);
      }
    } catch (error) {
      Alert.alert('No se pudo exportar', String(error));
    } finally {
      setExporting(false);
      setCaptureImageUri(null);
      setCaptureSpec(null);
    }
  };

  const handleDownloadExported = async () => {
    if (!exported) return;

    try {
      const { status } = await MediaLibrary.requestPermissionsAsync();
      if (status === 'granted') {
        await MediaLibrary.saveToLibraryAsync(exported.uri);
        Alert.alert('Descargada', 'La imagen se guardó en tu galería.');
        return;
      }
    } catch {
      // Expo Go ya no recibe acceso completo a la galería en Android (política
      // de Google Play) — MediaLibrary puede fallar aquí sin que el permiso en
      // sí esté denegado. Seguimos con una vía que sí guarda un archivo real
      // en el teléfono en vez de solo abrir el selector de compartir.
    }

    if (Platform.OS === 'android') {
      try {
        const permissions = await FileSystem.StorageAccessFramework.requestDirectoryPermissionsAsync();
        if (permissions.granted) {
          const ext = exported.uri.split('.').pop()?.toLowerCase() ?? 'jpg';
          const mimeType = ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg';
          const destUri = await FileSystem.StorageAccessFramework.createFileAsync(
            permissions.directoryUri,
            `COR_${Date.now()}`,
            mimeType
          );
          const base64 = await FileSystem.readAsStringAsync(exported.uri, { encoding: 'base64' });
          await FileSystem.writeAsStringAsync(destUri, base64, { encoding: 'base64' });
          Alert.alert('Descargada', 'La imagen se guardó en la carpeta que elegiste.');
          return;
        }
      } catch {
        // Sigue al respaldo de compartir si el picker de carpeta falla o se cancela.
      }
    }

    try {
      const available = await Sharing.isAvailableAsync();
      if (!available) {
        Alert.alert('No se pudo guardar', 'Este dispositivo no permite guardar ni compartir la imagen desde aquí.');
        return;
      }
      await Sharing.shareAsync(exported.uri);
    } catch (error) {
      Alert.alert('No se pudo descargar', String(error));
    }
  };

  return (
    <Screen padded={false}>
      {/*
        Vista de captura oculta: se pinta PRIMERO, dentro de los límites reales
        de la pantalla (no fuera de ella), para que el Header y el ScrollView
        que vienen después la tapen visualmente. Posicionarla fuera de los
        límites de la pantalla hace que algunos dispositivos Android/iOS no
        la rendericen en absoluto, dejando la captura en blanco.
      */}
      <View
        ref={hiddenViewRef}
        collapsable={false}
        style={{ position: 'absolute', top: 0, left: 0, width: captureSpec?.width || 1, height: captureSpec?.height || 1 }}
      >
        {captureImageUri && captureSpec ? (
          <Image
            source={{ uri: captureImageUri }}
            resizeMode="stretch"
            style={{ width: captureSpec.width, height: captureSpec.height }}
            onLoad={() => captureImageLoadResolver.current?.()}
          />
        ) : null}
        {captureBox ? (
          <View
            collapsable={false}
            style={[styles.watermarkBox, captureBox, { opacity: watermarkOpacity }]}
            pointerEvents="none"
          >
            <Logo height={captureBox.height} tone="light" onLoad={() => captureLogoLoadResolver.current?.()} />
            {watermarkVariant === 'logo_name' ? (
              <Text variant="caption" style={styles.watermarkCaption} numberOfLines={1}>
                AI AUTOMOTIVE STUDIO
              </Text>
            ) : null}
          </View>
        ) : null}
      </View>

      <View style={{ paddingHorizontal: theme.spacing.xl }}>
        <Header title="Exportar" onBack={() => navigation.goBack()} />
      </View>

      <ScrollView contentContainerStyle={{ paddingHorizontal: theme.spacing.xl, paddingBottom: theme.spacing.xl }}>
        <SectionLabel>Exportar</SectionLabel>
        <Text variant="title" style={{ marginTop: theme.spacing.md, marginBottom: theme.spacing.lg }}>
          Elige el formato
        </Text>

        <View
          onLayout={(e) => setPreview({ width: e.nativeEvent.layout.width, height: e.nativeEvent.layout.height })}
          style={[
            styles.preview,
            { aspectRatio: photoWidth / photoHeight, borderRadius: theme.radii.lg, backgroundColor: theme.colors.surface },
          ]}
        >
          <Image source={{ uri: resultImageUri }} resizeMode="cover" style={styles.previewImage} />
          {watermarkBox ? (
            <View style={[styles.watermarkBox, watermarkBox, { opacity: watermarkOpacity }]} pointerEvents="none">
              <Logo height={watermarkBox.height} tone="light" />
              {watermarkVariant === 'logo_name' ? (
                <Text variant="caption" style={styles.watermarkCaption} numberOfLines={1}>
                  AI AUTOMOTIVE STUDIO
                </Text>
              ) : null}
            </View>
          ) : null}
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

        <SectionLabel>Marca COR</SectionLabel>
        <View style={{ marginTop: theme.spacing.md }}>
          <SegmentedControl options={WATERMARK_OPTIONS} value={watermarkVariant} onChange={setWatermarkVariant} />
        </View>

        {watermarkVariant !== 'none' ? (
          <View style={{ marginTop: theme.spacing.lg, gap: theme.spacing.lg }}>
            <View style={styles.cornerGrid}>
              {CORNER_OPTIONS.map((opt) => {
                const selected = opt.value === watermarkCorner;
                return (
                  <Pressable
                    key={opt.value}
                    onPress={() => setWatermarkCorner(opt.value)}
                    style={[
                      styles.cornerChip,
                      {
                        borderRadius: theme.radii.sm,
                        borderColor: selected ? theme.colors.accent : theme.colors.border,
                        backgroundColor: selected ? `${theme.colors.accent}26` : 'transparent',
                      },
                    ]}
                  >
                    <Text variant="bodySmall" color={selected ? 'accent' : 'secondary'}>
                      {opt.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>

            <View>
              <View style={styles.sliderHeader}>
                <Text variant="label" color="secondary" uppercase>
                  Tamaño
                </Text>
                <Text variant="bodySmall" color="secondary">
                  {Math.round(watermarkSize * 100)}%
                </Text>
              </View>
              <View style={{ marginTop: theme.spacing.xs }}>
                <Slider value={watermarkSize} min={0.1} max={1} onChange={setWatermarkSize} />
              </View>
            </View>

            <View>
              <View style={styles.sliderHeader}>
                <Text variant="label" color="secondary" uppercase>
                  Opacidad
                </Text>
                <Text variant="bodySmall" color="secondary">
                  {Math.round(watermarkOpacity * 100)}%
                </Text>
              </View>
              <View style={{ marginTop: theme.spacing.xs }}>
                <Slider value={watermarkOpacity} min={0.2} max={1} onChange={setWatermarkOpacity} />
              </View>
            </View>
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
  watermarkBox: {
    position: 'absolute',
    alignItems: 'flex-start',
  },
  watermarkCaption: {
    color: '#FFFFFF',
    marginTop: 2,
    letterSpacing: 1,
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
  cornerGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  cornerChip: {
    borderWidth: StyleSheet.hairlineWidth * 1.5,
    paddingVertical: 8,
    paddingHorizontal: 12,
  },
  sliderHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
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
