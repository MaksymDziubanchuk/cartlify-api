import { findAll } from './services/getAllProducts.service.js';
import { findById, findVariant } from './services/getProductById.service.js';
import { findSuggestions } from './services/getProductSuggestions.service.js';
import { findCatalogFilters } from './services/getCatalogFilters.service.js';
import { restoreProduct } from './services/restoreProduct.service.js';
import { createProduct } from './services/createProduct.service.js';
import { updateProduct } from './services/updateProduct.service.js';
import { updateProductsBatch } from './services/updateProductsBatch.service.js';
import { setProductSale } from './services/setProductSale.service.js';
import { setProductSales } from './services/setProductSales.service.js';
import { updateProductsBulkPrice } from './services/updateProductsBulkPrice.service.js';
import { createReview } from './services/createReview.service.js';
import { findReviews } from './services/findReviews.service.js';
import { deleteProductReview } from './services/deleteReview.service.js';
import { deleteProductById } from './services/deleteProduct.service.js';
import { receiveStock } from './services/receiveStock.service.js';
import { writeOffStock } from './services/writeOffStock.service.js';
import { createVariants } from './services/createVariants.service.js';
import { updateVariant } from './services/updateVariant.service.js';
import { updateVariants } from './services/updateVariants.service.js';
import { updateVariantsBatch } from './services/updateVariantsBatch.service.js';
import { deleteVariant } from './services/deleteVariant.service.js';
import { restoreVariant } from './services/restoreVariant.service.js';
import { readGalleryRoom, uploadGallery } from './services/uploadGallery.service.js';
import { deleteGalleryImage } from './services/deleteGalleryImage.service.js';

export const productServices = {
  findAll,
  findSuggestions,
  findCatalogFilters,
  findById,
  findVariant,
  createVariants,
  updateVariant,
  updateVariants,
  updateVariantsBatch,
  deleteVariant,
  restoreVariant,
  readGalleryRoom,
  uploadGallery,
  deleteGalleryImage,
  restoreProduct,
  findReviews,
  createProduct,
  createReview,
  updateProduct,
  updateProductsBatch,
  setProductSale,
  setProductSales,
  updateProductsBulkPrice,
  deleteProductById,
  deleteProductReview,
  receiveStock,
  writeOffStock,
};
