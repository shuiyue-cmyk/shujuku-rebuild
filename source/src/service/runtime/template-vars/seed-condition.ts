/**
 * service/runtime/template-vars/seed-condition.ts
 * Seed 关键词表达式求值 + 统一条件表达式求值 + 条件模板解析
 * 从 helpers-template-vars.ts 拆出
 */
import { logDebug_ACU, logError_ACU, logWarn_ACU } from '../../../shared/utils';
import { evaluateCellExpression_ACU, normalizeOperators_ACU, compareValue_ACU } from './cell-utils';
import { getRandomVariable_ACU, getCalcVariable_ACU, getMaxVariable_ACU, getMinVariable_ACU } from './var-store-and-tags';
import { evaluateDbCondition, evaluateSqlCondition, getDbSqlVariable } from './sql-query-var';

  /**
   * 解析关键词表达式并判断是否匹配
   * 支持的语法：
   * - 简单匹配：战斗
   * - 或逻辑：战斗,打架
   * - 与逻辑：战斗&主角
   * - 非逻辑：!战斗
   * - 组合逻辑：(战斗&主角),感情
   * @param expression - 关键词表达式
   * @param content - 待检测的内容（最新用户输入 + 最新 AI 回复）
   * @param plotContent - 最新一层的推进数据（$6），可选
   * @returns 是否匹配
   */
  export function evaluateSeedExpression_ACU(expression: string, content: string, plotContent: string = '') {
    if (!expression || typeof expression !== 'string') return false;
    const contentText = typeof content === 'string' ? content : '';
    const plotText = typeof plotContent === 'string' ? plotContent : '';
    if (!contentText && !plotText) return false;
    
    const expr = expression.trim();
    if (!expr) return false;
    
    const combinedContent = contentText + '\n' + plotText;
    const lowerContent = combinedContent.toLowerCase();
    
    const checkKeyword = (keyword: string) => {
      const kw = keyword.trim();
      if (!kw) return false;
      
      if (kw.startsWith('!')) {
        const actualKw = kw.slice(1).trim();
        if (!actualKw) return true;
        return !lowerContent.includes(actualKw.toLowerCase());
      }
      
      return lowerContent.includes(kw.toLowerCase());
    };
    
    const checkAndGroup = (group: string) => {
      const keywords = group.split('&').map((k: string) => k.trim()).filter((k: string) => k);
      if (keywords.length === 0) return false;
      return keywords.every(kw => checkKeyword(kw));
    };
    
    const _parenResults: Record<string, boolean> = {};
    
    const processExpression = (expr: string): boolean => {
      let processed = expr;
      const parenRegex = /\(([^()]+)\)/g;
      let match;
      let idx = 0;
      
      while ((match = parenRegex.exec(expr)) !== null) {
        const innerExpr = match[1];
        const innerResult = processExpression(innerExpr);
        processed = processed.replace(match[0], `__PAREN_${idx}__`);
        _parenResults[`__PAREN_${idx}__`] = innerResult;
        idx++;
      }
      
      const orParts = processed.split(',').map((p: string) => p.trim()).filter((p: string) => p);
      
      if (orParts.length > 1) {
        return orParts.some(part => {
          if (_parenResults[part] !== undefined) {
            return _parenResults[part];
          }
          if (part.includes('&')) {
            return checkAndGroup(part);
          }
          return checkKeyword(part);
        });
      }
      
      const singlePart = orParts[0] || '';
      if (_parenResults[singlePart] !== undefined) {
        return _parenResults[singlePart];
      }
      if (singlePart.includes('&')) {
        return checkAndGroup(singlePart);
      }
      return checkKeyword(singlePart);
    };
    
    return processExpression(expr);
  }

  // =========================
  // 条件表达式求值
  // =========================

  /**
   * 解析单个子条件（seed:、cell:、random:、calc:、max:、min:）
   */
  function evaluateSubCondition_ACU(subCondition: string, context: Record<string, any>) {
    if (!subCondition || typeof subCondition !== 'string') return false;
    
    const trimmed = subCondition.trim();
    if (!trimmed) return false;
    
    let isNegated = false;
    let actualCondition = trimmed;
    
    if (trimmed.startsWith('!')) {
      isNegated = true;
      actualCondition = trimmed.slice(1).trim();
    }
    
    if (actualCondition.startsWith('seed:')) {
      const keywordExpr = actualCondition.slice(5).trim();
      let result = evaluateSeedExpression_ACU(keywordExpr, context.seedContent || '', context.plotContent || '');
      return isNegated ? !result : result;
      
    } else if (actualCondition.startsWith('cell:')) {
      const cellExpr = actualCondition.slice(5).trim();
      let result = evaluateCellExpression_ACU(cellExpr, context.allTablesJson);
      return isNegated ? !result : result;
      
    } else if (actualCondition.startsWith('random:')) {
      const randomExpr = actualCondition.slice(7).trim();
      let result = evaluateNumericCondition_ACU(randomExpr, 'random');
      return isNegated ? !result : result;
      
    } else if (actualCondition.startsWith('calc:')) {
      const calcExpr = actualCondition.slice(5).trim();
      let result = evaluateNumericCondition_ACU(calcExpr, 'calc');
      return isNegated ? !result : result;
      
    } else if (actualCondition.startsWith('max:')) {
      const maxExpr = actualCondition.slice(4).trim();
      let result = evaluateNumericCondition_ACU(maxExpr, 'max');
      return isNegated ? !result : result;
      
    } else if (actualCondition.startsWith('min:')) {
      const minExpr = actualCondition.slice(4).trim();
      let result = evaluateNumericCondition_ACU(minExpr, 'min');
      return isNegated ? !result : result;
      
    } else if (actualCondition.startsWith('db:')) {
      const dbExpr = actualCondition.slice(3).trim();
      let result = evaluateDbCondition(dbExpr);
      return isNegated ? !result : result;
      
    } else if (actualCondition.startsWith('sql:')) {
      const sqlExpr = actualCondition.slice(4).trim();
      let result = evaluateSqlCondition(sqlExpr);
      return isNegated ? !result : result;
      
    } else if (actualCondition.startsWith('v:')) {
      // 变量条件：v:变量名 运算符 值
      const varExpr = actualCondition.slice(2).trim();
      let result = evaluateVarCondition_ACU(varExpr);
      return isNegated ? !result : result;
      
    } else {
      logWarn_ACU('[条件模板] 子条件缺少前缀，默认作为关键词匹配:', actualCondition);
      let result = evaluateSeedExpression_ACU(actualCondition, context.seedContent || '', context.plotContent || '');
      return isNegated ? !result : result;
    }
  }

  // 已保存的模板依赖这个运算符优先顺序。按符号在表达式中的位置选择会改变旧表达式的求值。
  const COMPARISON_OPERATORS = ['>=', '<=', '!=', '==', '>', '<'] as const;

  function splitComparison_ACU(expression: string) {
    for (const operator of COMPARISON_OPERATORS) {
      const index = expression.indexOf(operator);
      if (index !== -1) {
        return {
          operator,
          reference: expression.slice(0, index).trim(),
          expected: expression.slice(index + operator.length).trim(),
        };
      }
    }
    return null;
  }

  function readRandomConditionValue_ACU(reference: string): number | null {
    const inline = reference.match(/^(\d+)-(\d+)$/);
    if (!inline) return getRandomVariable_ACU(reference);
    const min = parseInt(inline[1], 10);
    const max = parseInt(inline[2], 10);
    const value = Math.floor(Math.random() * (Math.abs(max - min) + 1)) + Math.min(min, max);
    logDebug_ACU('[条件模板] 内联随机数生成:', value, '范围:', min, '-', max);
    return value;
  }

  const NUMERIC_CONDITIONS = {
    calc: { read: getCalcVariable_ACU, source: 'evaluateCalcCondition_ACU', label: '计算' },
    max: { read: getMaxVariable_ACU, source: 'evaluateMaxCondition_ACU', label: '最大值' },
    min: { read: getMinVariable_ACU, source: 'evaluateMinCondition_ACU', label: '最小值' },
    random: { read: readRandomConditionValue_ACU, source: 'evaluateRandomExpression_ACU', label: '随机数' },
  };

  function evaluateNumericCondition_ACU(expression: string, kind: keyof typeof NUMERIC_CONDITIONS): boolean {
    if (!expression || typeof expression !== 'string') return false;
    const expr = normalizeOperators_ACU(expression).trim();
    if (!expr) return false;

    const condition = NUMERIC_CONDITIONS[kind];
    const comparison = splitComparison_ACU(expr);
    if (!comparison) {
      logWarn_ACU(`[条件模板] ${condition.source}: 未找到有效的比较运算符, expression=`, expression);
      return false;
    }

    const value = condition.read(comparison.reference);
    if (value === null) {
      logWarn_ACU(`[条件模板] ${condition.source}: 未找到${condition.label}变量:`, comparison.reference);
      return false;
    }
    const expected = parseFloat(comparison.expected);
    if (isNaN(expected)) {
      logWarn_ACU(`[条件模板] ${condition.source}: 无效的比较值:`, comparison.expected);
      return false;
    }
    return compareValue_ACU(value, comparison.operator, expected);
  }

  /**
   * 解析统一条件表达式（支持括号分组、& 和 , 运算符）
   * 运算优先级：括号 > & (AND) > , (OR)
   */
  export function evaluateCondExpression_ACU(expression: string, context: Record<string, any>) {
    if (!expression || typeof expression !== 'string') return false;
    
    const expr = expression.trim();
    if (!expr) return false;
    
    let pos = 0;
    
    const skipWhitespace = () => {
      while (pos < expr.length && /\s/.test(expr[pos])) {
        pos++;
      }
    };
    
    const parseOrExpr = (): boolean => {
      skipWhitespace();
      let result: boolean = parseAndExpr();
      
      while (pos < expr.length) {
        skipWhitespace();
        if (expr[pos] === ',') {
          pos++;
          skipWhitespace();
          const right = parseAndExpr();
          result = result || right;
        } else {
          break;
        }
      }
      
      return result;
    };
    
    const parseAndExpr = (): boolean => {
      skipWhitespace();
      let result: boolean = parsePrimary();
      
      while (pos < expr.length) {
        skipWhitespace();
        if (expr[pos] === '&') {
          pos++;
          skipWhitespace();
          const right = parsePrimary();
          result = result && right;
        } else {
          break;
        }
      }
      
      return result;
    };
    
    const parsePrimary = (): boolean => {
      skipWhitespace();
      
      if (pos >= expr.length) return false;
      
      let isNegated = false;
      if (expr[pos] === '!') {
        isNegated = true;
        pos++;
        skipWhitespace();
      }
      
      if (expr[pos] === '(') {
        pos++;
        skipWhitespace();
        const result: boolean = parseOrExpr();
        skipWhitespace();
        if (pos < expr.length && expr[pos] === ')') {
          pos++;
        }
        return isNegated ? !result : result;
      }
      
      let subCond = '';
      let parenDepth = 0;
      while (pos < expr.length) {
        const ch = expr[pos];
        if (ch === '(') {
          parenDepth++;
          subCond += ch;
          pos++;
        } else if (ch === ')') {
          if (parenDepth > 0) {
            parenDepth--;
            subCond += ch;
            pos++;
          } else {
            // 深度为 0 的 ) 是外层分组括号的闭合，终止提取
            break;
          }
        } else if ((ch === '&' || ch === ',') && parenDepth === 0) {
          // 只有在括号深度为 0 时，& 和 , 才是逻辑运算符
          break;
        } else {
          subCond += ch;
          pos++;
        }
      }
      
      const result = evaluateSubCondition_ACU(subCond, context);
      return isNegated ? !result : result;
    };
    
    try {
      const result = parseOrExpr();
      skipWhitespace();
      return result;
    } catch (e) {
      logError_ACU('[条件模板] evaluateCondExpression_ACU 解析出错:', e, 'expression:', expression);
      return false;
    }
  }

  /**
   * 解析变量条件表达式
   * 语法：v:变量名 运算符 值
   * 示例：v:sword_count > 3、v:total == 100
   * 无运算符时做 truthy 判断
   */
  function evaluateVarCondition_ACU(expression: string) {
    if (!expression || typeof expression !== 'string') return false;
    
    const expr = normalizeOperators_ACU(expression).trim();
    if (!expr) return false;
    
    const comparison = splitComparison_ACU(expr);

    if (!comparison) {
      const value = getDbSqlVariable(expr.trim());
      if (value === null) {
        logWarn_ACU('[条件模板] evaluateVarCondition_ACU: 未找到变量:', expr);
        return false;
      }
      // 非零/非空/非false = true
      if (typeof value === 'number') return value !== 0;
      if (typeof value === 'string') return value !== '' && value !== '0' && value !== 'false';
      return !!value;
    }
    
    const { operator, reference, expected } = comparison;
    const varValue = getDbSqlVariable(reference);
    if (varValue === null) {
      logWarn_ACU('[条件模板] evaluateVarCondition_ACU: 未找到变量:', reference);
      return false;
    }
    
    const numCompareValue = parseFloat(expected);
    if (!isNaN(numCompareValue) && typeof varValue === 'number') {
      return compareValue_ACU(varValue, operator, numCompareValue);
    }
    
    return compareValue_ACU(varValue, operator, expected);
  }


