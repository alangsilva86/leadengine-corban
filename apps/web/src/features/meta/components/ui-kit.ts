import type { FC, ReactNode } from 'react';

import * as AlertDialogUi from '@/components/ui/alert-dialog.jsx';
import * as AvatarUi from '@/components/ui/avatar.jsx';
import * as CheckboxUi from '@/components/ui/checkbox.jsx';
import * as DropdownMenuUi from '@/components/ui/dropdown-menu.jsx';
import * as RadioGroupUi from '@/components/ui/radio-group.jsx';
import * as SheetUi from '@/components/ui/sheet.jsx';
import * as TableUi from '@/components/ui/table.jsx';
import * as TooltipUi from '@/components/ui/tooltip.jsx';

/**
 * Os componentes de components/ui são .jsx sem tipos: o TypeScript infere `className` (e outras props
 * desestruturadas) como obrigatórias e acusa erro em todo uso a partir de .tsx. Aqui eles são reexportados com uma
 * assinatura aberta, só para a feature Meta — o kit compartilhado fica como está.
 */
type LooseComponent = FC<Record<string, unknown> & { children?: ReactNode }>;
const loose = (component: unknown) => component as LooseComponent;

export const AlertDialog = loose(AlertDialogUi.AlertDialog);
export const AlertDialogAction = loose(AlertDialogUi.AlertDialogAction);
export const AlertDialogCancel = loose(AlertDialogUi.AlertDialogCancel);
export const AlertDialogContent = loose(AlertDialogUi.AlertDialogContent);
export const AlertDialogDescription = loose(AlertDialogUi.AlertDialogDescription);
export const AlertDialogFooter = loose(AlertDialogUi.AlertDialogFooter);
export const AlertDialogHeader = loose(AlertDialogUi.AlertDialogHeader);
export const AlertDialogTitle = loose(AlertDialogUi.AlertDialogTitle);

export const Avatar = loose(AvatarUi.Avatar);
export const AvatarFallback = loose(AvatarUi.AvatarFallback);
export const AvatarImage = loose(AvatarUi.AvatarImage);

export const Checkbox = loose(CheckboxUi.Checkbox);

export const DropdownMenu = loose(DropdownMenuUi.DropdownMenu);
export const DropdownMenuContent = loose(DropdownMenuUi.DropdownMenuContent);
export const DropdownMenuItem = loose(DropdownMenuUi.DropdownMenuItem);
export const DropdownMenuLabel = loose(DropdownMenuUi.DropdownMenuLabel);
export const DropdownMenuSeparator = loose(DropdownMenuUi.DropdownMenuSeparator);
export const DropdownMenuTrigger = loose(DropdownMenuUi.DropdownMenuTrigger);

export const RadioGroup = loose(RadioGroupUi.RadioGroup);
export const RadioGroupItem = loose(RadioGroupUi.RadioGroupItem);

export const Sheet = loose(SheetUi.Sheet);
export const SheetContent = loose(SheetUi.SheetContent);
export const SheetDescription = loose(SheetUi.SheetDescription);
export const SheetFooter = loose(SheetUi.SheetFooter);
export const SheetHeader = loose(SheetUi.SheetHeader);
export const SheetTitle = loose(SheetUi.SheetTitle);

export const Table = loose(TableUi.Table);
export const TableBody = loose(TableUi.TableBody);
export const TableCell = loose(TableUi.TableCell);
export const TableHead = loose(TableUi.TableHead);
export const TableHeader = loose(TableUi.TableHeader);
export const TableRow = loose(TableUi.TableRow);

export const Tooltip = loose(TooltipUi.Tooltip);
export const TooltipContent = loose(TooltipUi.TooltipContent);
export const TooltipProvider = loose(TooltipUi.TooltipProvider);
export const TooltipTrigger = loose(TooltipUi.TooltipTrigger);
