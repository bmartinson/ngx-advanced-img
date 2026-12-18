/* eslint-disable @typescript-eslint/no-explicit-any */
import * as ExifReader from 'exifreader';
import type libheif from 'libheif-js/wasm-bundle';

type LibheifModule = typeof libheif;

export interface INgxAdvancedImgHeicConversion {
  exifData: any;
  blob: Blob;
}

export class NgxAdvancedImgHeicConverter {
  private static libheifPromise: Promise<LibheifModule> | null = null;

  /**
   * Loads the libheif-js WebAssembly bundle on first use and caches it for the current JavaScript context.
   * A dynamic import keeps libheif-js out of the bundle of every app that imports this library.
   * @returns Promise resolving to the libheif-js module
   */
  private static loadLibheif(): Promise<LibheifModule> {
    // The specifier must be a string literal so that bundlers can split it into its own chunk.
    NgxAdvancedImgHeicConverter.libheifPromise ??= import('libheif-js/wasm-bundle')
      .then((module: any) => (module.default ?? module) as LibheifModule)
      .catch((error: unknown) => {
        // clear the cache so that a later call can retry after a failed chunk load
        NgxAdvancedImgHeicConverter.libheifPromise = null;
        throw error;
      });

    return NgxAdvancedImgHeicConverter.libheifPromise;
  }

  /**
   * Converts the result of a libheif-js HEIC decoding into an ImageData object.
   * Based on a helper function used in the heic2any library.
   * @param image DecodeResult object from libheif-js
   * @returns Promise resolving to an ImageData object
   */
  public static processSingleImage(image: libheif.DecodeResult): Promise<ImageData> {
    return new Promise((resolve, reject) => {
      try {
        const w = image.get_width();
        const h = image.get_height();
        const whiteImage = new ImageData(w, h);

        for (let i = 0; i < w * h; i++) {
          whiteImage.data[i * 4 + 3] = 255;
        }

        image.display(whiteImage, (imageData: ImageData | null) => {
          if (!imageData) {
            return reject(
              new Error(
                'ERR_LIBHEIF Error while processing single image and generating image data, could not ensure image'
              )
            );
          }

          resolve(imageData);
        });
      } catch (error) {
        reject(new Error(`ERR_LIBHEIF: Unexpected error occurred - ${error instanceof Error ? error.message : error}`));
      }
    });
  }

  /**
   * Converts a ImageData object to a Blob using an OffscreenCanvas.
   * OffscreenCanvas is used so that this function can be called in a Web Worker.
   * @param imageData Pixel data to convert to a Blob
   * @param mimeType The mimetype of the resulting blob
   * @param quality The quality of the resulting conversion
   * @returns
   */
  public static imageDataToBlobOffscreen(imageData: ImageData, mimeType: string, quality: number): Promise<Blob> {
    return new Promise((resolve, reject) => {
      try {
        // Create an offscreen canvas
        const offscreenCanvas: OffscreenCanvas = new OffscreenCanvas(imageData.width, imageData.height);
        const ctx: OffscreenCanvasRenderingContext2D | null = offscreenCanvas.getContext('2d');

        if (!ctx) {
          return reject(new Error('Could not get 2d context'));
        }

        ctx.putImageData(imageData, 0, 0);

        offscreenCanvas
          .convertToBlob({ type: mimeType, quality: quality })
          .then(resolve)
          .catch(error => {
            reject(new Error('ERR_CANVAS Error on converting imagedata to blob: ' + error));
          });
      } catch (error) {
        reject(new Error(`ERR_LIBHEIF: Unexpected error occurred - ${error instanceof Error ? error.message : error}`));
      }
    });
  }

  /**
   * Decodes a buffer containing HEIC data into an ImageData object using the libheif-js WebAssembly bundle.
   * @param buffer
   * @returns ImageData object containing raw pixel data
   */
  public static async decodeHeic(buffer: Uint8Array): Promise<ImageData> {
    const heif = await NgxAdvancedImgHeicConverter.loadLibheif();
    const decoder = new heif.HeifDecoder();
    const arrayBuffer = buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength) as ArrayBuffer;
    let imagesArr = decoder.decode(arrayBuffer);

    if (!imagesArr || !imagesArr.length) {
      return Promise.reject(new Error('ERR_LIBHEIF format not supported'));
    }

    imagesArr = imagesArr.filter((x: libheif.DecodeResult) => {
      let valid = true;
      try {
        /*
        sometimes the heic container is valid
        yet the images themselves are corrupt
        */
        x.get_height();
      } catch (e) {
        valid = false;

        console.error('The image appears to be corrupt.', e);
      }

      return valid;
    });

    if (!imagesArr.length) {
      return Promise.reject(new Error("ERR_LIBHEIF Heic doesn't contain valid images"));
    }

    // use the first frame if heic contains multiple images
    return NgxAdvancedImgHeicConverter.processSingleImage(imagesArr[0]);
  }

  /**
   * Converts a Blob containing HEIC data to a Blob containing JPEG data
   * using the libheif-js WebAssembly bundle.
   * @param src
   * @returns
   */
  public static async convert(src: Blob, mimeType = 'image/jpeg'): Promise<INgxAdvancedImgHeicConversion> {
    // if no valid source, then reject the load
    if (!src) {
      return Promise.reject(new Error('No valid source provided'));
    }

    return new Promise((resolve, reject) => {
      // begin parsing of exif data before loss during conversion
      const exifPromise = ExifReader.load(new File([src], `photo-${Date.now()}.heic`));

      const fileReader: FileReader = new FileReader();

      fileReader.onload = async (event: Event) => {
        try {
          const buffer: Uint8Array = new Uint8Array((event.target as any).result);

          const imageData = await NgxAdvancedImgHeicConverter.decodeHeic(buffer);

          const blob = await NgxAdvancedImgHeicConverter.imageDataToBlobOffscreen(imageData, mimeType, 0.92);

          let exifData = await exifPromise;

          // ExifReader returns tags in a slightly different format, so convert to a more similar structure
          exifData = Object.keys(exifData).reduce((acc, key) => {
            acc[key] = exifData[key].description || exifData[key].value || null;

            // use numeric value for orientation
            if (key === 'Orientation') {
              acc[key] = exifData[key]?.value || 1;
            }

            return acc;
          }, {} as any);

          resolve({
            exifData,
            blob,
          });
        } catch (error) {
          if (error instanceof Error) {
            reject(error); // Return the original error directly
          } else {
            reject(new Error(`Failed to convert HEIC to ${mimeType}. Original error: ${JSON.stringify(error)}`));
          }
        }
      };

      // if we fail to load the file header data, throw an error to be captured by the promise catch
      fileReader.onerror = () => {
        reject(new Error('Failed to load file header data'));
      };

      // load the file data array buffer once we have the blob
      fileReader.readAsArrayBuffer(src);
    });
  }
}
